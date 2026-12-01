'use strict';

/* TODO:
- lable reply textarea
- Make the chekbox appear above the suggested changes even when activated
*/


const commentBoxes = require('ep_comments_page/static/js/commentBoxes');
const commentIcons = require('ep_comments_page/static/js/commentIcons');
const commentL10n = require('ep_comments_page/static/js/commentL10n');
const events = require('ep_comments_page/static/js/copyPasteEvents');
const moment = require('ep_comments_page/static/js/moment-with-locales.min');
// Expose the moment instance on the chrome window so frontend tests (which
// no longer have `window.require` available in the Playwright bundle) can
// share locale state with the plugin. Harmless in production — a single
// read-only reference to the already-loaded module.
if (typeof window !== 'undefined') window.__epcpMoment = moment;
const newComment = require('ep_comments_page/static/js/newComment');
// Sub-path import keeps the client bundle clean. Importing the top-level
// `ep_plugin_helpers` index pulls in every helper's getters; `settings` and
// `toggle` reach server-only modules (eejs, Settings) which esbuild can't
// resolve for the browser.
const {padToggle} = require('ep_plugin_helpers/pad-toggle');
const {padSocketAuth} = require('ep_plugin_helpers/socket-origin');
const preCommentMark = require('ep_comments_page/static/js/preCommentMark');
const getCommentIdOnFirstPositionSelected = events.getCommentIdOnFirstPositionSelected;
const hasCommentOnSelection = events.hasCommentOnSelection;
const Security = require('ep_etherpad-lite/static/js/security');
const socketIoClient = require('socket.io-client');
const socketIo = socketIoClient.default || socketIoClient;

// Trailing-edge debounce (replaces the former underscore dependency, #263).
const debounce = (fn, wait) => {
  let timeout;
  return function (...args) {
    clearTimeout(timeout);
    timeout = setTimeout(() => fn.apply(this, args), wait);
  };
};

const cssFiles = [
  'ep_comments_page/static/css/comment.css',
  'ep_comments_page/static/css/commentIcon.css',
];

// Same config as the server-side instance — must agree on pluginName,
// settingId, l10nId, and defaultLabel for the checkbox ids and clientVars
// lookup to line up.
const commentsToggle = padToggle({
  pluginName: 'ep_comments_page',
  settingId: 'comments',
  l10nId: 'ep_comments_page.show_comments',
  defaultLabel: 'Show Comments',
  defaultEnabled: true,
});

const UPDATE_COMMENT_LINE_POSITION_EVENT = 'updateCommentLinePosition';

const parseMultiline = (text) => {
  if (!text) return text;
  text = JSON.stringify(text);
  return text.substr(1, (text.length - 2));
};

/* ********************************************************************
 *                         ep_comments Plugin                         *
 ******************************************************************** */

// Container
const EpComments = function (context) {
  this.container = null;
  this.padOuter = null;
  this.padInner = null;
  this.ace = context.ace;

  // Required for instances running on weird ports
  // This probably needs some work for instances running on root or not on /p/
  const loc = document.location;
  const port = loc.port === '' ? (loc.protocol === 'https:' ? 443 : 80) : loc.port;

  // Derive the socket.io path from the Etherpad base URL so that it works
  // behind a reverse proxy with a path prefix (e.g. /etherpad/api/{group}/).
  const pad = require('ep_etherpad-lite/static/js/pad');
  const basePath = pad.baseURL || new URL('..', loc.href).pathname;
  const url = `${loc.protocol}//${loc.hostname}:${port}/comment`;

  this.padId = clientVars.padId;
  this.socket = socketIo.connect(url, {
    path: `${basePath}socket.io`,
    query: `padId=${this.padId}`,
    // Core's pad socket token: tells the server this socket was opened by an
    // Etherpad page, so it may use the visitor's cookies.
    auth: padSocketAuth(basePath),
  });

  this.comments = [];
  this.commentReplies = {};
  this.mapFakeComments = [];
  this.mapOriginalCommentsId = [];
  this.shouldCollectComment = false;
  this.initDone = this.init();
  this.preCommentMarker = preCommentMark.init(this.ace);
};

// Init Etherpad plugin comment pads
EpComments.prototype.init = async function () {
  const self = this;
  moment.locale(html10n.getLanguage());

  // Init prerequisite
  this.findContainers();
  this.insertContainers(); // Insert comment containers in sidebar

  // On read-only pads, tag the outer body so the CSS can hide the edit/delete
  // controls (#112). The sidebar lives in the ace_outer iframe, which doesn't
  // get core's `readonly` body class. The server already rejects writes from
  // read-only sessions; this just removes the dead controls from the UI.
  if (clientVars.readonly && this.outerBody) {
    this.outerBody.addClass('comments-readonly');
  }

  // Init icons container
  commentIcons.insertContainer();

  const [comments, replies] = await Promise.all([this.getComments(), this.getCommentReplies()]);
  if (!$.isEmptyObject(comments)) {
    this.setComments(comments);
    this.collectComments();
  }
  if (!$.isEmptyObject(replies)) {
    this.commentReplies = replies;
    this.collectCommentReplies();
  }
  this.commentRepliesListen();
  this.commentListen();

  // Init add push event
  this.pushComment('add', (commentId, comment) => {
    this.setComment(commentId, comment);
    this.collectCommentsAfterSomeIntervalsOfTime();
  });

  // When language is changed, we need to reload the comments to make sure
  // all templates are localized
  html10n.bind('localized', () => {
    // Fall back to 'en' if moment.js doesn't support the language.
    moment.locale([html10n.getLanguage(), 'en']);
    this.localizeExistingComments();
  });

  // Recalculate position when editor is resized
  $('#settings input, #skin-variant-full-width').on('change', (e) => {
    this.setYofComments();
  });
  this.padInner.contents().on(UPDATE_COMMENT_LINE_POSITION_EVENT, (e) => {
    this.setYofComments();
  });
  $(window).resize(debounce(() => { this.setYofComments(); }, 100));

  // Refresh the "N minutes ago" relative-time strings (#154). The original
  // date is stored in the `datetime` attribute so we can recompute
  // `fromNow()` without needing to track the cached string anywhere.
  setInterval(() => this.refreshRelativeDates(), 60 * 1000);

  // On click comment icon toolbar
  $('.addComment').on('click', (e) => {
    e.preventDefault(); // stops focus from being lost
    // An aria-disabled control must not be activatable by mouse or keyboard
    // (keyboard Enter/Space on the link also fires click), so don't open the
    // form while there is no selection (#96). Check the LIVE selection rather
    // than the cached disabled-state, which can lag a just-made selection and
    // would wrongly block a valid click.
    if (!this.hasSelectionForComment()) return;
    this.displayNewCommentForm();
  });
  // Start disabled-looking: nothing is selected on load (#96). aceEditEvent
  // keeps it in sync from here on.
  this.$addCommentButtons = $('.addComment');
  this._addCommentDisabled = true;
  this._lastHasSelection = false;
  this.$addCommentButtons.addClass('comment-btn-disabled').attr('aria-disabled', 'true');

  // #8: don't offer commenting to read-only viewers unless an admin enabled it.
  if (clientVars.readonly && !clientVars.allowReadonlyComments) {
    $('.addComment').hide();
  }

  // #241: navigate to the previous/next comment from an open comment box, so
  // you don't have to hover precisely between adjacent comments.
  this.container.parent().on('click', '.comment-nav-prev', function (e) {
    e.preventDefault();
    self.navigateComment($(this), -1);
  });
  this.container.parent().on('click', '.comment-nav-next', function (e) {
    e.preventDefault();
    self.navigateComment($(this), 1);
  });

  // #12/#5: the all-comments overview is driven by the "Show all comments"
  // checkbox in the user Settings pane (rendered server-side by the
  // ep_plugin_helpers toggle). Restore its cookie state, reflect it into the
  // panel, and persist + react on change. (The toggle helper's own init isn't
  // importable client-side — it pulls server-only modules — so the small
  // cookie/bind mirrors it here.)
  const padcookie = require('ep_etherpad-lite/static/js/pad_cookie').padcookie;
  const $overviewToggle = $('#options-comments-overview');
  if (padcookie.getPref('comments-overview') === true) $overviewToggle.prop('checked', true);
  this.setCommentsOverviewVisible($overviewToggle.is(':checked'));
  $overviewToggle.on('change', () => {
    const on = $overviewToggle.is(':checked');
    padcookie.setPref('comments-overview', on);
    this.setCommentsOverviewVisible(on);
  });

  // Import for below listener : we are using this.container.parent() so we include
  // events on both comment-modal and sidebar

  // Listen for events to delete a comment
  // All this does is remove the comment attr on the selection
  this.container.parent().on('click', '.comment-delete', async function () {
    const commentId = $(this).closest('.comment-container')[0].id;
    try {
      await self._send('deleteComment', {
        padId: self.padId,
        commentId,
        authorId: clientVars.userId,
      });
    } catch (err) {
      if (err.message !== 'unauth') throw err; // Let the uncaught error handler handle it.
      $.gritter.add({
        title: html10n.translations['ep_comments_page.error'] || 'Error',
        text: html10n.translations['ep_comments_page.error.delete_unauth'] ||
          'You cannot delete other users comments!',
        class_name: 'error',
      });
      return;
    }
    self.deleteComment(commentId);
    const padOuter = $('iframe[name="ace_outer"]').contents();
    const padInner = padOuter.find('iframe[name="ace_inner"]');
    const selector = `.${commentId}`;
    const ace = self.ace;

    ace.callWithAce((aceTop) => {
      const repArr = aceTop.ace_getRepFromSelector(selector, padInner);
      // rep is an array of reps.. I will need to iterate over each to do something meaningful..
      $.each(repArr, (index, rep) => {
        // I don't think we need this nested call
        ace.callWithAce((ace) => {
          ace.ace_performSelectionChange(rep[0], rep[1], true);
          ace.ace_setAttributeOnSelection('comment', 'comment-deleted');
          // Note that this is the correct way of doing it, instead of there being
          // a commentId we now flag it as "comment-deleted"
        });
      });
    }, 'deleteCommentedSelection', true);
  });

  // Listen for events to edit a comment
  // Here, it adds a form to edit the comment text
  this.container.parent().on('click', '.comment-edit', function () {
    const $commentBox = $(this).closest('.comment-container');
    $commentBox.addClass('editing');

    const textBox = self.findCommentText($commentBox).last();

    // if edit form not already there
    if (textBox.siblings('.comment-edit-form').length === 0) {
      // add a form to edit the field
      const data = {};
      data.text = textBox.text();
      const content = $('#editCommentTemplate').tmpl(data);
      // localize the comment/reply edit form
      commentL10n.localize(content);
      // insert form
      textBox.before(content);
    }
  });

  // submit the edition on the text and update the comment text
  this.container.parent().on('click', '.comment-edit-submit', async function (e) {
    e.preventDefault();
    e.stopPropagation();
    const $commentBox = $(this).closest('.comment-container');
    const $commentForm = $(this).closest('.comment-edit-form');
    const commentId = $commentBox.data('commentid');
    const commentText = $commentForm.find('.comment-edit-text').val();
    const data = {};
    data.commentId = commentId;
    data.padId = clientVars.padId;
    data.commentText = commentText;
    data.authorId = clientVars.userId;

    try {
      await self._send('updateCommentText', data);
    } catch (err) {
      if (err.message !== 'unauth') throw err; // Let the uncaught error handler handle it.
      $.gritter.add({
        title: html10n.translations['ep_comments_page.error'] || 'Error',
        text: html10n.translations['ep_comments_page.error.edit_unauth'] ||
          'You cannot edit other users comments!',
        class_name: 'error',
      });
      return;
    }
    $commentForm.remove();
    $commentBox.removeClass('editing');
    self.updateCommentBoxText(commentId, commentText);

    // although the comment or reply was saved on the data base successfully, it needs
    // to update the comment or comment reply variable with the new text saved
    self.setCommentOrReplyNewText(commentId, commentText);
    // Reflect the edit in an open all-comments overview immediately (#12).
    self.refreshCommentsOverview();
  });

  // hide the edit form and make the comment author and text visible again
  this.container.parent().on('click', '.comment-edit-cancel', function (e) {
    e.preventDefault();
    e.stopPropagation();
    const $commentBox = $(this).closest('.comment-container');
    const textBox = self.findCommentText($commentBox).last();
    textBox.siblings('.comment-edit-form').remove();
    $commentBox.removeClass('editing');
  });

  // Listen for include suggested change toggle
  this.container.parent().on('change', '.suggestion-checkbox', function () {
    const parentComment = $(this).closest('.comment-container');
    const parentSuggest = $(this).closest('.comment-reply, .new-comment-popup');

    if ($(this).is(':checked')) {
      const commentId = parentComment.data('commentid');
      const padOuter = $('iframe[name="ace_outer"]').contents();
      const padInner = padOuter.find('iframe[name="ace_inner"]');

      const currentString = padInner.contents().find(`.${commentId}`).text();

      // Pad text is user-controlled: show it as text, never parse it as HTML.
      parentSuggest.find('.from-value').text(currentString);
      // Update l10n args so the translated label shows the actual selected text
      const fromLabel = parentSuggest.find('.suggestion-create .from-label')[0];
      if (fromLabel) {
        fromLabel.dataset.l10nArgs = JSON.stringify({changeFrom: currentString || ''});
        html10n.translateElement(html10n.translations, fromLabel);
      }
      parentSuggest.find('.suggestion').show();
    } else {
      parentSuggest.find('.suggestion').hide();
    }
  });

  // User accepts or revert a change
  this.container.parent().on('submit', '.comment-changeTo-form', function (e) {
    e.preventDefault();
    const data = self.getCommentData();
    const commentEl = $(this).closest('.comment-container');
    data.commentId = commentEl.data('commentid');
    const padOuter = $('iframe[name="ace_outer"]').contents();
    const padInner = padOuter.find('iframe[name="ace_inner"]').contents();

    // Are we reverting a change?
    const isRevert = commentEl.hasClass('change-accepted');
    // Suggestion values are user-controlled text: read them as text and write
    // them back as text nodes, never as HTML.
    const newString =
      isRevert ? $(this).find('.from-value').text() : $(this).find('.to-value').text();

    // In case of suggested change is inside a reply, the parentId is different from the commentId
    // (=replyId)
    const parentId = $(this).closest('.sidebar-comment').data('commentid');
    // Nuke all that aren't first lines of this comment
    padInner.find(`.${parentId}:not(:first)`).html('');

    const padCommentSpan = padInner.find(`.${parentId}`).first();
    const doc = padCommentSpan[0] ? padCommentSpan[0].ownerDocument : document;
    const nodes = [];
    newString.split(/\r\n|\r/).forEach((part, i) => {
      if (i > 0) nodes.push(doc.createElement('br'));
      nodes.push(doc.createTextNode(part));
    });

    // Write the new pad contents
    padCommentSpan.empty().append(nodes);

    // Force ace to pick up the DOM change so it is committed to the
    // changeset and propagated to other users.
    self.ace.callWithAce((ace) => {
      ace.ace_fastIncorp();
    }, 'acceptOrRevertSuggestion', true);

    if (isRevert) {
      // Tell all users this change was reverted
      self._send('revertChange', data);
      self.showChangeAsReverted(data.commentId);
    } else {
      // Tell all users this change was accepted
      self._send('acceptChange', data);
      // Update our own comments container with the accepted change
      self.showChangeAsAccepted(data.commentId);
    }

    // TODO: we need ace editor to commit the change so other people get it
    // currently after approving or reverting, you need to do other thing on the pad
    // for ace to commit
  });

  // When input reply is focused we display more option
  this.container.parent().on('focus', '.comment-content', function (e) {
    $(this).closest('.new-comment').addClass('editing');
  });
  // When we leave we reset the form option to its minimal (only input)
  this.container.parent().on('mouseleave', '.comment-container', function (e) {
    $(this).find('.suggestion-checkbox').prop('checked', false);
    $(this).find('.new-comment').removeClass('editing');
  });

  // When a reply get submitted
  this.container.parent().on('submit', '.new-comment', async function (e) {
    e.preventDefault();

    const data = self.getCommentData();
    data.commentId = $(this).closest('.comment-container').data('commentid');
    data.reply = $(this).find('.comment-content').val();
    data.changeTo = $(this).find('.to-value').val() || null;
    data.changeFrom = $(this).find('.from-value').text() || null;
    $(this).trigger('reset_reply');
    await self._send('addCommentReply', data);
    const replies = await self.getCommentReplies();
    self.commentReplies = replies;
    self.collectCommentReplies();
    // Once the new reply is displayed, we clear the form
    $('iframe[name="ace_outer"]').contents().find('.new-comment').removeClass('editing');
  });
  this.container.parent().on('reset_reply', '.new-comment', function (e) {
    // Reset the form
    $(this).find('.comment-content').val('');
    $(this).find(':focus').blur();
    $(this).find('.to-value').val('');
    $(this).find('.suggestion-checkbox').prop('checked', false);
    $(this).removeClass('editing');
  });
  // When click cancel reply
  this.container.parent().on('click', '.btn-cancel-reply', function (e) {
    $(this).closest('.new-comment').trigger('reset_reply');
  });


  // Wire up parallel User Settings + Pad Wide Settings checkboxes. Helper
  // owns cookie persistence, broadcast sync, and enforce; we just react to
  // the resolved effective value.
  const applyVisibility = (checked) => {
    this.padOuter.find('#comments, #commentIcons').toggleClass('active', checked);
    $('body').toggleClass('comments-active', checked);
    $('iframe[name="ace_outer"]').contents().find('body').toggleClass('comments-active', checked);
  };
  commentsToggle.init({onChange: applyVisibility});

  // Override copy, cut, paste events so that the comment class is preserved.
  // Chrome doesn't copy classes when only the inner span of a comment is
  // selected, so we re-apply them on paste.
  this.padInner.contents().on('copy', (e) => {
    events.addTextOnClipboard(
        e, this.ace, this.padInner, false, this.comments, this.commentReplies);
  });

  this.padInner.contents().on('cut', (e) => {
    events.addTextOnClipboard(e, this.ace, this.padInner, true);
  });

  this.padInner.contents().on('paste', (e) => {
    events.saveCommentsAndReplies(e);
  });
};

EpComments.prototype.findCommentText = function ($commentBox) {
  const isReply = $commentBox.hasClass('sidebar-comment-reply');
  if (isReply) return $commentBox.find('.comment-text');
  return $commentBox.find('.compact-display-content .comment-text, ' +
                          '.full-display-content .comment-title-wrapper .comment-text');
};
// This function is useful to collect new comments on the collaborators
EpComments.prototype.collectCommentsAfterSomeIntervalsOfTime = async function () {
  await new Promise((resolve) => window.setTimeout(resolve, 300));
  this.collectComments();

  let countComments = Object.keys(this.comments).length;
  const padOuter = $('iframe[name="ace_outer"]').contents();
  this.padOuter = padOuter;
  this.padInner = padOuter.find('iframe[name="ace_inner"]');
  let padComment = this.padInner.contents().find('.comment');
  if (countComments <= padComment.length) return;

  await new Promise((resolve) => window.setTimeout(resolve, 1000));
  this.collectComments();
  countComments = Object.keys(this.comments).length;
  padComment = this.padInner.contents().find('.comment');
  if (countComments <= padComment.length) return;

  await new Promise((resolve) => window.setTimeout(resolve, 3000));
  this.collectComments();
  countComments = Object.keys(this.comments).length;
  padComment = this.padInner.contents().find('.comment');
  if (countComments <= padComment.length) return;

  await new Promise((resolve) => window.setTimeout(resolve, 9000));
  this.collectComments();
};

// Insert comments container on element use for linenumbers
EpComments.prototype.findContainers = function () {
  const padOuter = $('iframe[name="ace_outer"]').contents();
  this.padOuter = padOuter;
  this.padInner = padOuter.find('iframe[name="ace_inner"]');
  this.outerBody = padOuter.find('#outerdocbody');
};

// Collect Comments and link text content to the comments div
EpComments.prototype.collectComments = function (callback) {
  const self = this;
  const container = this.container;
  const comments = this.comments;
  const padComment = this.padInner.contents().find('.comment');

  padComment.each(function (it) {
    const $this = $(this);
    const cls = $this.attr('class');
    const classCommentId = /(?:^| )(c-[A-Za-z0-9]*)/.exec(cls);
    const commentId = (classCommentId) ? classCommentId[1] : null;
    if (!commentId) return;

    self.padInner.contents().find('#innerdocbody').addClass('comments');

    const commentElm = container.find(`#${commentId}`);

    const comment = comments[commentId];
    if (comment) {
      comment.data.changeFrom = parseMultiline(comment.data.changeFrom);
      // If comment is not in sidebar insert it
      if (commentElm.length === 0) {
        self.insertComment(commentId, comment.data, it);
      }
      // localize comment element
      commentL10n.localize(commentElm);
    }
    const prevCommentElm = commentElm.prev();
    let commentPos = 0;

    if (prevCommentElm.length !== 0) {
      const prevCommentPos = prevCommentElm.css('top');
      const prevCommentHeight = prevCommentElm.innerHeight();

      commentPos = parseInt(prevCommentPos) + prevCommentHeight + 30;
    }

    commentElm.css({top: commentPos});
  });

  // Bind event handlers only once — collectComments is called repeatedly
  // and re-binding causes handlers to stack up (fixes #214).
  if (!this._eventsBound) {
    this._eventsBound = true;
    let hideCommentTimer;

    // HOVER SIDEBAR COMMENT
    this.container.on('mouseover', '.sidebar-comment', (e) => {
      clearTimeout(hideCommentTimer);
      commentBoxes.highlightComment(e.currentTarget.id, e);
    }).on('mouseout', '.sidebar-comment', (e) => {
      hideCommentTimer = setTimeout(() => {
        commentBoxes.hideComment(e.currentTarget.id);
      }, 1000);
    });

    // HOVER OR CLICK THE COMMENTED TEXT IN THE EDITOR
    this.padInner.contents().on('mouseover', '.comment', function (e) {
      if (container.is(':visible')) {
        clearTimeout(hideCommentTimer);
        const commentId = self.commentIdOf(e);
        commentBoxes.highlightComment(commentId, e, $(this));
      }
    });

    this.padInner.contents().on('click', '.comment', function (e) {
      // When comments are displayed as gutter icons, the user opens the
      // comment by clicking the icon — the inline `.comment` span should
      // behave like ordinary prose, so links inside a comment remain
      // clickable. Previously the click handler popped up a modal
      // intercepting the link click (#90).
      if (clientVars.displayCommentAsIcon) return;
      const commentId = self.commentIdOf(e);
      commentBoxes.highlightComment(commentId, e, $(this));
    });

    this.padInner.contents().on('mouseleave', '.comment', (e) => {
      const commentOpenedByClickOnIcon = commentIcons.isCommentOpenedByClickOnIcon();
      if (!commentOpenedByClickOnIcon && container.is(':visible')) {
        hideCommentTimer = setTimeout(() => {
          self.closeOpenedComment(e);
        }, 1000);
      }
    });

    this.addListenersToCloseOpenedComment();
  }

  this.setYofComments();
  // Keep the overview panel (#12) in sync when comments are (re)collected.
  this.refreshCommentsOverview();
  if (callback) callback();
};

EpComments.prototype.addListenersToCloseOpenedComment = function () {
  // we need to add listeners to the different iframes of the page
  $(document).on('touchstart click', (e) => {
    this.closeOpenedCommentIfNotOnSelectedElements(e);
  });
  this.padOuter.find('html').on('touchstart click', (e) => {
    this.closeOpenedCommentIfNotOnSelectedElements(e);
  });
  this.padInner.contents().find('html').on('touchstart click', (e) => {
    this.closeOpenedCommentIfNotOnSelectedElements(e);
  });
};

// Close comment that is opened
EpComments.prototype.closeOpenedComment = function (e) {
  const commentId = this.commentIdOf(e);
  commentBoxes.hideComment(commentId);
};

// Close comment if event target was outside of comment or on a comment icon
EpComments.prototype.closeOpenedCommentIfNotOnSelectedElements = function (e) {
  // Don't do anything if clicked on the allowed elements:
  // any of the comment icons
  if (commentIcons.shouldNotCloseComment(e) || commentBoxes.shouldNotCloseComment(e)) return;
  // All clear, can close the comment
  this.closeOpenedComment(e);
};

// Collect Comments and link text content to the comments div
EpComments.prototype.collectCommentReplies = function (callback) {
  $.each(this.commentReplies, (replyId, reply) => {
    const commentId = reply.commentId;
    if (commentId) {
      // tell comment icon that this comment has 1+ replies
      commentIcons.commentHasReply(commentId);

      const existsAlready = $('iframe[name="ace_outer"]').contents().find(`#${replyId}`).length;
      if (existsAlready) return;

      reply.replyId = replyId;
      reply.text = reply.text || '';
      reply.date = moment(reply.timestamp).fromNow();
      reply.formattedDate = new Date(reply.timestamp).toISOString();

      const content = $('#replyTemplate').tmpl(reply);
      if (reply.author !== clientVars.userId) {
        $(content).find('.comment-edit').remove();
      }
      // localize comment reply
      commentL10n.localize(content);
      const repliesContainer =
        $('iframe[name="ace_outer"]').contents().find(`#${commentId} .comment-replies-container`);
      repliesContainer.append(content);
    }
  });
};

EpComments.prototype.commentIdOf = function (e) {
  const cls = e.currentTarget.classList;
  const classCommentId = /(?:^| )(c-[A-Za-z0-9]*)/.exec(cls);

  return (classCommentId) ? classCommentId[1] : null;
};

// Insert comment container in sidebar
EpComments.prototype.insertContainers = function () {
  const target = $('iframe[name="ace_outer"]').contents().find('#outerdocbody');

  // Create hover modal
  target.prepend(
      $('<div>').addClass('comment-modal popup').append(
          $('<div>').addClass('popup-content comment-modal-comment')));

  // Add comments side bar container
  target.prepend($('<div>').attr('id', 'comments'));

  this.container = this.padOuter.find('#comments');
};

// Insert a comment node
// Resolve a comment author's Etherpad colour (#6). The current user's colour is
// always on clientVars.userColor; other authors come from the historical author
// data core ships in clientVars. colorId is normally a hex string, but resolve a
// palette index too just in case. Returns null when unknown.
EpComments.prototype.authorColor = function (authorId) {
  try {
    if (clientVars.showAuthorColor === false) return null;
    let colorId = null;
    if (authorId && authorId === clientVars.userId && clientVars.userColor != null) {
      colorId = clientVars.userColor;
    } else {
      const cv = clientVars.collab_client_vars;
      const data = cv && cv.historicalAuthorData && cv.historicalAuthorData[authorId];
      colorId = data ? data.colorId : null;
    }
    if (colorId == null) return null;
    // colorId may be a hex string or a palette index, depending on how the
    // author's colour was stored — resolve the index to a hex either way.
    if (typeof colorId === 'number') colorId = (clientVars.colorPalette || [])[colorId];
    return colorId || null;
  } catch (err) {
    return null;
  }
};

EpComments.prototype.insertComment = function (commentId, comment, index) {
  let content = null;
  const container = this.container;
  const commentAfterIndex = container.find('.sidebar-comment').eq(index);

  comment.commentId = commentId;
  comment.reply = true;
  content = $('#commentsTemplate').tmpl(comment);
  content.find('.from-label')[0].dataset.l10nArgs = JSON.stringify({
    changeFrom: comment.changeFrom,
    changeTo: comment.changeTo,
  });
  if (comment.author !== clientVars.userId) {
    $(content).find('.comment-actions-wrapper').addClass('hidden');
  }
  // #6: tag the box with the author's colour as a left-border accent. A border
  // (rather than text/background colour) keeps the comment readable whatever
  // the author's pastel happens to be.
  const color = this.authorColor(comment.author);
  if (color) content.css('border-left', `3px solid ${color}`);
  commentL10n.localize(content);

  // position doesn't seem to be relative to rep

  if (index === 0) {
    content.prependTo(container);
  } else if (commentAfterIndex.length === 0) {
    content.appendTo(container);
  } else {
    commentAfterIndex.before(content);
  }

  // insert icon
  commentIcons.addIcon(commentId, comment);
};

// Set all comments to be inline with their target REP
EpComments.prototype.setYofComments = function () {
  // for each comment in the pad
  const padOuter = $('iframe[name="ace_outer"]').contents();
  const padInner = padOuter.find('iframe[name="ace_inner"]');
  const inlineComments = this.getFirstOcurrenceOfCommentIds();
  const commentsToBeShown = [];
  const innerPaddingTop = parseInt(padInner.css('padding-top').split('px')[0]) || 0;

  // First pass: compute each comment box's natural target top (aligned to its
  // commented text). Collected up-front so the second pass can de-overlap
  // comments that share a line (#181) instead of stacking them at the same Y.
  const targets = [];
  $.each(inlineComments, function () {
    const match = /(?:^| )(c-[A-Za-z0-9]*)/.exec(this.className);
    if (!match || !match[1]) return;
    let topOffset = this.offsetTop + innerPaddingTop;
    topOffset += parseInt($(this).css('padding-top').split('px')[0]) || 0;
    targets.push({commentId: match[1], top: topOffset});
  });

  // Lay the boxes out top-to-bottom. When two comments resolve to the same (or
  // overlapping) Y — e.g. two comments on one line — push the later one down so
  // both stay visible and clickable instead of overlapping (#181). Comments on
  // distinct lines keep their natural position because their natural top is
  // already past the previous box's bottom.
  targets.sort((a, b) => a.top - b.top);
  const gap = 4;
  let lastBottom = -Infinity;
  for (const target of targets) {
    const commentEle = padOuter.find(`#${target.commentId}`);
    const top = Math.max(target.top, lastBottom + gap);
    // adjust outer comment...
    commentBoxes.adjustTopOf(target.commentId, top);
    // ... and adjust icons too (icons stay aligned to the text line)
    commentIcons.adjustTopOf(target.commentId, target.top);

    // A collapsed box is a single compact line; measure it so the next box
    // clears it. outerHeight may be 0 if the box is hidden — fall back to a
    // sensible compact-row height so stacking still separates them.
    const height = commentEle.outerHeight(true) || 24;
    lastBottom = top + height;

    // mark this comment to be displayed if it was visible before we start adjusting its position
    if (commentIcons.shouldShow(commentEle)) commentsToBeShown.push(commentEle);
  }

  // re-display comments that were visible before
  commentsToBeShown.forEach((commentEle) => {
    commentEle.show();
  });
};

EpComments.prototype.getFirstOcurrenceOfCommentIds = function () {
  const padOuter = $('iframe[name="ace_outer"]').contents();
  const padInner = padOuter.find('iframe[name="ace_inner"]').contents();
  const commentsId = this.getUniqueCommentsId(padInner);
  const firstOcurrenceOfCommentIds =
    commentsId.map((commentId) => padInner.find(`.${commentId}`).first().get(0));
  return firstOcurrenceOfCommentIds;
};

EpComments.prototype.getUniqueCommentsId = function (padInner) {
  const inlineComments = padInner.find('.comment').toArray();
  const commentsId = inlineComments.map((inlineComment) => {
    const commentId = /(?:^| )(c-[A-Za-z0-9]*)/.exec(inlineComment.className);
    // avoid when it has a '.comment' that it has a fakeComment class 'fakecomment-123' yet.
    if (commentId && commentId[1]) return commentId[1];
  });
  const onlyUnique = (value, index, self) => self.indexOf(value) === index;
  // Drop falsy IDs (e.g. fakecomment-* spans created transiently during paste
  // flows return undefined above) so consumers like navigateComment() never
  // index into an undefined entry and stall (#241).
  return commentsId.filter(Boolean).filter(onlyUnique);
};

// Indicates if all comments are on the correct Y position, and don't need to
// be adjusted
EpComments.prototype.allCommentsOnCorrectYPosition = function () {
  // for each comment in the pad
  const padOuter = $('iframe[name="ace_outer"]').contents();
  const padInner = padOuter.find('iframe[name="ace_inner"]');
  const inlineComments = padInner.contents().find('.comment');
  let allCommentsAreCorrect = true;

  $.each(inlineComments, function () {
    const y = this.offsetTop;
    const commentId = /(?:^| )(c-[A-Za-z0-9]*)/.exec(this.className);
    if (commentId && commentId[1]) {
      if (!commentBoxes.isOnTop(commentId[1], y)) { // found one comment on the incorrect place
        allCommentsAreCorrect = false;
        return false; // to break loop
      }
    }
  });

  return allCommentsAreCorrect;
};

// Recompute "N minutes ago" style text on every `.comment-created-at`
// element, using the ISO timestamp stored in the element's `datetime`
// attribute as the source of truth (#154).
EpComments.prototype.refreshRelativeDates = function () {
  if (this.container == null) return;
  this.container.find('.comment-created-at[datetime]').each(function () {
    const iso = $(this).attr('datetime');
    if (!iso) return;
    const next = moment(iso).fromNow();
    if ($(this).text() !== next) $(this).text(next);
  });
};

EpComments.prototype.localizeExistingComments = function () {
  const self = this;
  const padComments = this.padInner.contents().find('.comment');
  const comments = this.comments;

  padComments.each((key, it) => {
    const $this = $(it);
    const cls = $this.attr('class');
    const classCommentId = /(?:^| )(c-[A-Za-z0-9]*)/.exec(cls);
    const commentId = (classCommentId) ? classCommentId[1] : null;

    if (commentId != null) {
      const commentElm = self.container.find(`#${commentId}`);
      const comment = comments[commentId];

      // localize comment element...
      commentL10n.localize(commentElm);
      // ... and update its date
      comment.data.date = moment(comment.data.timestamp).fromNow();
      comment.data.formattedDate = new Date(comment.data.timestamp).toISOString();
      $(commentElm).find('.comment-created-at').html(comment.data.date);
    }
  });
};

// Set comments content data
EpComments.prototype.setComments = function (comments) {
  for (const [commentId, comment] of Object.entries(comments)) {
    this.setComment(commentId, comment);
  }
};

// Set comment data
EpComments.prototype.setComment = function (commentId, comment) {
  const comments = this.comments;
  comment.date = moment(comment.timestamp).fromNow();
  comment.formattedDate = new Date(comment.timestamp).toISOString();

  if (comments[commentId] == null) comments[commentId] = {};
  comments[commentId].data = comment;
};

// commentReply = ['c-reply-123', commentDataObject]
// commentDataObject = {author:..., name:..., text:..., ...}
EpComments.prototype.setCommentReply = function (commentReply) {
  const commentReplies = this.commentReplies;
  const replyId = commentReply[0];
  commentReplies[replyId] = commentReply[1];
};

// set the text of the comment or comment reply
EpComments.prototype.setCommentOrReplyNewText = function (commentOrReplyId, text) {
  if (this.comments[commentOrReplyId]) {
    this.comments[commentOrReplyId].data.text = text;
  } else if (this.commentReplies[commentOrReplyId]) {
    this.commentReplies[commentOrReplyId].text = text;
  }
};

EpComments.prototype._send = async function (type, ...args) {
  // Time-bound socket.emit so a failed/idle /comment namespace doesn't
  // wedge plugin init forever. The init flow needs getComments and
  // getCommentReplies to resolve so pad.plugins.ep_comments_page lands
  // on window; if the socket is silently disconnected (e.g. namespace
  // mounting changed across an Etherpad upgrade) the plugin would hang
  // every pad load. After 5s, resolve with an empty payload so init
  // completes; live comment add/remove events still flow once the
  // socket recovers via socket.io's own reconnect logic.
  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err != null) return reject(Object.assign(new Error(err.message), {name: err.name}));
      resolve(val);
    };
    this.socket.emit(type, ...args, finish);
    setTimeout(() => finish(null, {}), 5_000);
  });
};

// Get all comments
EpComments.prototype.getComments = async function () {
  return (await this._send('getComments', {padId: this.padId})).comments;
};

// Get all comment replies
EpComments.prototype.getCommentReplies = async function () {
  return (await this._send('getCommentReplies', {padId: this.padId})).replies;
};

EpComments.prototype.getCommentData = function () {
  const data = {};

  // Insert comment data
  data.padId = this.padId;
  data.comment = {};
  data.comment.author = clientVars.userId;
  data.comment.name = pad.myUserInfo.name;
  data.comment.timestamp = new Date().getTime();

  // If client is anonymous
  if (data.comment.name === undefined) {
    data.comment.name = clientVars.userAgent;
  }

  return data;
};

// Delete a pad comment
EpComments.prototype.deleteComment = function (commentId) {
  while ($('iframe[name="ace_outer"]').contents().find(`#${commentId}`).length > 0) {
    $('iframe[name="ace_outer"]').contents().find(`#${commentId}`).remove();
  }
  while ($('iframe[name="ace_outer"]').contents().find(`#icon-${commentId}`).length > 0) {
    $('iframe[name="ace_outer"]').contents().find(`#icon-${commentId}`).remove();
  }
  // Drop it from the in-memory store too so the overview panel (#12) and any
  // other readers don't keep a deleted comment around.
  if (this.comments && this.comments[commentId]) delete this.comments[commentId];
  this.refreshCommentsOverview();
};

const cloneLine = (line) => {
  const padOuter = $('iframe[name="ace_outer"]').contents();
  const padInner = padOuter.find('iframe[name="ace_inner"]');

  const lineElem = $(line.lineNode);
  const lineClone = lineElem.clone();
  const innerOffset = $(padInner).offset().left;
  const innerPadding = parseInt(padInner.css('padding-left') + lineElem.offset().left);
  const innerdocbodyMargin = innerOffset + innerPadding || 0;
  padInner.contents().find('body').append(lineClone);
  lineClone.css({position: 'absolute'});
  lineClone.css(lineElem.offset());
  lineClone.css({left: innerdocbodyMargin});
  lineClone.width(lineElem.width());

  return lineClone;
};

let isHeading = function (index) {
  const attribs = this.documentAttributeManager.getAttributesOnLine(index);
  for (let i = 0; i < attribs.length; i++) {
    if (attribs[i][0] === 'heading') {
      const value = attribs[i][1];
      i = attribs.length;
      return value;
    }
  }
  return false;
};

const getXYOffsetOfRep = (rep) => {
  let selStart = rep.selStart;
  let selEnd = rep.selEnd;
  // make sure end is after start
  if (selStart[0] > selEnd[0] || (selStart[0] === selEnd[0] && selStart[1] > selEnd[1])) {
    selEnd = selStart;
    selStart = [...selStart];
  }

  let startIndex = 0;
  const endIndex = selEnd[1];
  const lineIndex = selEnd[0];
  if (selStart[0] === selEnd[0]) {
    startIndex = selStart[1];
  }

  const padInner = $('iframe[name="ace_outer"]').contents().find('iframe[name="ace_inner"]');

  // Get the target Line
  const startLine = rep.lines.atIndex(selStart[0]);
  const endLine = rep.lines.atIndex(selEnd[0]);
  const clone = cloneLine(endLine);
  let lineText = Security.escapeHTML($(endLine.lineNode).text()).split('');
  lineText.splice(endIndex, 0, '</span>');
  lineText.splice(startIndex, 0, '<span id="selectWorker">');
  lineText = lineText.join('');

  const heading = isHeading(lineIndex);
  if (heading) {
    lineText = `<${heading}>${lineText}</${heading}>`;
  }
  $(clone).html(lineText);

  // Is the line visible yet?
  if ($(startLine.lineNode).length !== 0) {
    const worker = $(clone).find('#selectWorker');
    // A standard generic offset'
    let top = worker.offset().top + padInner.offset().top + parseInt(padInner.css('padding-top'));
    let left = worker.offset().left;
    // adjust position
    top += worker[0].offsetHeight;

    if (left < 0) {
      left = 0;
    }
    // Remove the clone element
    $(clone).remove();
    return [left, top];
  }
};

// #96: keep the toolbar "Add comment" button's state in sync with the
// selection — commenting requires a non-empty selection. While disabled the
// button is also not activatable (see the click guard above).
EpComments.prototype.updateAddCommentButtonState = function (rep) {
  if (!rep || !rep.selStart || !rep.selEnd) return;
  const hasSelection =
    rep.selStart[0] !== rep.selEnd[0] || rep.selStart[1] !== rep.selEnd[1];
  // aceEditEvent is a hot hook; skip the DOM query/writes when the selection
  // state hasn't changed since the last event (#96).
  if (hasSelection === this._lastHasSelection) return;
  this._lastHasSelection = hasSelection;
  this._addCommentDisabled = !hasSelection;
  // Reuse the cached button collection; re-query once if it wasn't ready yet.
  if (!this.$addCommentButtons || !this.$addCommentButtons.length) {
    this.$addCommentButtons = $('.addComment');
  }
  this.$addCommentButtons
      .toggleClass('comment-btn-disabled', !hasSelection)
      .attr('aria-disabled', String(!hasSelection));
};

// #95: floating "add comment" button anchored to the current selection.
// Lazily build the element once, in the same container the new-comment popup
// uses (#editorcontainerbox), so it shares the popup's coordinate space.
EpComments.prototype.ensureFloatingAddCommentButton = function () {
  if (this.$floatingAddComment && this.$floatingAddComment.length) {
    return this.$floatingAddComment;
  }
  const self = this;
  const $btn = $('<div>')
      .addClass('floating-add-comment')
      .attr('role', 'button')
      .attr('tabindex', '0')
      // Localize via data-l10n-id (sets the title/accessible name through
      // html10n) rather than a hardcoded aria-label, so it translates and
      // re-localizes on language change (#95).
      .attr('data-l10n-id', 'ep_comments_page.add_comment.title')
      .attr('title',
          (html10n.translations && html10n.translations['ep_comments_page.add_comment.title']) ||
            'Add comment')
      .append($('<span>').addClass('buttonicon buttonicon-comment-medical'));
  // mousedown.preventDefault keeps the editor selection intact (same trick the
  // toolbar button uses), so displayNewCommentForm still sees the selection.
  $btn.on('mousedown', (e) => e.preventDefault());
  $btn.on('click', (e) => {
    e.preventDefault();
    self.hideFloatingAddCommentButton();
    self.displayNewCommentForm();
  });
  // ARIA button semantics: a non-native button must be activatable by keyboard
  // (Enter / Space), not just click (#95).
  $btn.on('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      $btn.trigger('click');
    }
  });
  $btn.appendTo($('#editorcontainerbox'));
  this.$floatingAddComment = $btn;
  return $btn;
};

EpComments.prototype.hideFloatingAddCommentButton = function () {
  if (this.$floatingAddComment) this.$floatingAddComment.removeClass('visible');
};

EpComments.prototype.updateFloatingAddCommentButton = function (rep) {
  if (clientVars.floatingCommentButton === false) return;
  if (!rep || !rep.selStart || !rep.selEnd) return;
  const hasSelection =
    rep.selStart[0] !== rep.selEnd[0] || rep.selStart[1] !== rep.selEnd[1];
  if (!hasSelection) return this.hideFloatingAddCommentButton();
  // On read-only pads commenting isn't possible unless an admin opted in with
  // `allowReadonlyComments` (#454), so don't offer the button by default.
  if (clientVars.readonly && !clientVars.allowReadonlyComments) {
    return this.hideFloatingAddCommentButton();
  }
  // Don't compete with the new-comment form once it's open over the selection.
  if ($('#newComment').hasClass('popup-show')) return this.hideFloatingAddCommentButton();

  const position = getXYOffsetOfRep(rep); // [left, top] in #editorcontainerbox space
  if (!position) return this.hideFloatingAddCommentButton();

  const $btn = this.ensureFloatingAddCommentButton();
  const container = $('#editorcontainerbox');
  const containerWidth = container.width() || 0;
  const btnWidth = $btn.outerWidth(true) || 28;
  // Reuse the on-screen clamp idea from #192 so the button never spills off the
  // edge on a narrow / mobile viewport.
  const margin = 6;
  let left = position[0] + 4;
  left = Math.min(Math.max(left, margin), Math.max(margin, containerWidth - btnWidth - margin));
  const top = Math.max(margin, position[1] + 2);
  $btn.css({left: `${left}px`, top: `${top}px`}).addClass('visible');
};

// #12: a togglable panel listing every comment in the pad, with click-to-jump.
// Distinct from the Y-aligned sidebar — this is a flat, scrollable index.
EpComments.prototype.ensureCommentsOverview = function () {
  if (this.$commentsOverview && this.$commentsOverview.length) return this.$commentsOverview;
  const self = this;
  const $panel = $('<div>').attr('id', 'comments-overview');
  const headerText =
    (html10n.translations && html10n.translations['ep_comments_page.comments_overview.header']) ||
      'All comments';
  $panel.append($('<div>').addClass('comments-overview-header').text(headerText));
  $panel.append($('<div>').addClass('comments-overview-list'));
  // Jump to the clicked comment (event-delegated so it survives re-renders).
  $panel.on('click', '.comments-overview-row', function () {
    self.jumpToComment($(this).attr('data-commentid'));
  });
  $panel.appendTo($('#editorcontainerbox'));
  this.$commentsOverview = $panel;
  return $panel;
};

// Resolve a comment author's Etherpad colour for the overview tint. The current
// user's colour is on clientVars.userColor; other authors come from the
// historical author data core ships in clientVars. colorId is normally a hex
// string but may be a palette index. Returns null when unknown (#12).
EpComments.prototype.authorColor = function (authorId) {
  try {
    if (clientVars.showAuthorColor === false) return null;
    let colorId = null;
    if (authorId && authorId === clientVars.userId && clientVars.userColor != null) {
      colorId = clientVars.userColor;
    } else {
      const cv = clientVars.collab_client_vars;
      const data = cv && cv.historicalAuthorData && cv.historicalAuthorData[authorId];
      colorId = data ? data.colorId : null;
    }
    if (colorId == null) return null;
    if (typeof colorId === 'number') colorId = (clientVars.colorPalette || [])[colorId];
    return colorId || null;
  } catch (err) {
    return null;
  }
};

EpComments.prototype.refreshCommentsOverview = function () {
  if (!this.$commentsOverview || !this.$commentsOverview.hasClass('visible')) return;
  const $list = this.$commentsOverview.find('.comments-overview-list').empty();
  const comments = this.comments || {};
  const ids = Object.keys(comments);
  if (!ids.length) {
    const emptyText =
      (html10n.translations &&
        html10n.translations['ep_comments_page.comments_overview.empty']) || 'No comments yet';
    $list.append($('<div>').addClass('comments-overview-empty').text(emptyText));
    return;
  }
  ids.forEach((commentId) => {
    const data = (comments[commentId] && comments[commentId].data) || {};
    const $row = $('<div>')
        .addClass('comments-overview-row')
        .attr('data-commentid', commentId);
    if (data.changeAccepted) $row.addClass('resolved');
    const color = this.authorColor && this.authorColor(data.author);
    if (color) $row.css('border-left', `3px solid ${color}`);
    $row.append($('<span>').addClass('comments-overview-author').text(data.name || 'Anonymous'));
    $row.append($('<span>').addClass('comments-overview-text').text(data.text || ''));
    $list.append($row);
  });
};

EpComments.prototype.setCommentsOverviewVisible = function (visible) {
  const $panel = this.ensureCommentsOverview();
  $panel.toggleClass('visible', !!visible);
  if (visible) this.refreshCommentsOverview();
};

EpComments.prototype.jumpToComment = function (commentId) {
  if (!commentId) return;
  const padOuter = $('iframe[name="ace_outer"]').contents();
  const padInner = padOuter.find('iframe[name="ace_inner"]');
  const span = padInner.contents().find(`.${commentId}`).first();
  if (span.length) {
    const y = span[0].offsetTop;
    padOuter.find('#outerdocbody').scrollTop(y);
    padOuter.find('#outerdocbody').parent().scrollTop(y);
  }
  // Re-align and open the target comment box.
  this.setYofComments();
  padOuter.find('#comments .sidebar-comment').removeClass('full-display');
  padOuter.find(`#${commentId}`).addClass('full-display');
};

// #241: open the comment adjacent (dir = -1 prev, +1 next) to the one whose
// nav arrow was clicked, in document order, wrapping around the ends. Scrolls
// the editor to it and opens its box, so a reviewer can step through comments
// without hovering precisely over each highlight.
EpComments.prototype.navigateComment = function ($el, dir) {
  const padOuter = $('iframe[name="ace_outer"]').contents();
  const innerDoc = padOuter.find('iframe[name="ace_inner"]').contents();
  const currentId = $el.closest('.sidebar-comment').attr('data-commentid');
  const ordered = this.getUniqueCommentsId(innerDoc); // document order
  if (!ordered.length) return;
  const idx = ordered.indexOf(currentId);
  if (idx === -1) return;
  const targetId = ordered[(idx + dir + ordered.length) % ordered.length];
  if (!targetId || targetId === currentId) return;

  const span = innerDoc.find(`.${targetId}`).first();
  if (span.length) {
    const y = span[0].offsetTop;
    padOuter.find('#outerdocbody').scrollTop(y);
    padOuter.find('#outerdocbody').parent().scrollTop(y);
  }
  this.setYofComments();
  // Open the target's sidebar box. On narrow/mobile viewports the sidebar is
  // hidden (comments use a tap-triggered modal), so just scrolling is the
  // sensible behaviour there — and it avoids the eventless modal path.
  if (padOuter.find('#comments').is(':visible')) {
    commentBoxes.highlightComment(targetId);
  }
};

// True when there is a non-collapsed selection right now. Read live from ace so
// the add-comment activation guard (#96) reflects the actual selection rather
// than the cached, possibly-stale, disabled-state flag.
EpComments.prototype.hasSelectionForComment = function () {
  // Default to allowing: displayNewCommentForm reads the selection itself and
  // bails (with a hint) when empty, so only block here when we affirmatively
  // observe a collapsed selection — never on a read failure (#96).
  let hasSelection = true;
  try {
    this.ace.callWithAce((ace) => {
      const rep = ace.ace_getRep();
      if (rep && rep.selStart && rep.selEnd) {
        hasSelection =
          rep.selStart[0] !== rep.selEnd[0] || rep.selStart[1] !== rep.selEnd[1];
      }
    }, 'hasSelectionForComment', true);
  } catch (err) { hasSelection = true; }
  return hasSelection;
};

EpComments.prototype.displayNewCommentForm = function () {
  this.hideFloatingAddCommentButton();
  const rep = {};
  const ace = this.ace;

  ace.callWithAce((ace) => {
    const saveRep = ace.ace_getRep();

    rep.lines = saveRep.lines;
    rep.selStart = saveRep.selStart;
    rep.selEnd = saveRep.selEnd;
  }, 'saveCommentedSelection', true);

  const selectedText = this.getSelectedText(rep);
  // we have nothing selected, do nothing
  const noTextSelected = (selectedText.length === 0);
  if (noTextSelected) {
    $.gritter.add({
      text: html10n.translations['ep_comments_page.add_comment.hint'] ||
          'Please first select the text to comment',
    });
    return;
  }

  this.createNewCommentFormIfDontExist(rep);

  // Write the text to the changeFrom form
  $('#newComment').find('.from-value').text(selectedText);

  // Check if the first element selected is visible in the viewport
  const $firstSelectedElement = this.getFirstElementSelected();
  const firstSelectedElementInViewport = this.isElementInViewport($firstSelectedElement);

  if (!firstSelectedElementInViewport) {
    this.scrollViewportIfSelectedTextIsNotVisible($firstSelectedElement);
  }

  // Display form
  const position = getXYOffsetOfRep(rep);
  newComment.showNewCommentPopup(position);
};

EpComments.prototype.scrollViewportIfSelectedTextIsNotVisible = function ($firstSelectedElement) {
  // Set the top of the form to be the same Y as the target Rep
  const y = $firstSelectedElement.offsetTop;
  const padOuter = $('iframe[name="ace_outer"]').contents();
  padOuter.find('#outerdocbody').scrollTop(y); // Works in Chrome
  padOuter.find('#outerdocbody').parent().scrollTop(y); // Works in Firefox
};

EpComments.prototype.isElementInViewport = function (element) {
  const elementPosition = element.getBoundingClientRect();
  const outerdocbody = $('iframe[name="ace_outer"]').contents().find('#outerdocbody');
  const scrolltop = (outerdocbody.scrollTop() ||
                     // Works only on Firefox:
                     outerdocbody.parent().scrollTop());
  // position relative to the current viewport
  const elementPositionTopOnViewport = elementPosition.top - scrolltop;
  const elementPositionBottomOnViewport = elementPosition.bottom - scrolltop;

  const $aceOuter = $('iframe[name="ace_outer"]');
  const aceOuterHeight = $aceOuter.height();
  const aceOuterPaddingTop = this.getIntValueOfCSSProperty($aceOuter, 'padding-top');

  const clientHeight = aceOuterHeight - aceOuterPaddingTop;

  const elementAboveViewportTop = elementPositionTopOnViewport < 0;
  const elementBelowViewportBottom = elementPositionBottomOnViewport > clientHeight;

  return !(elementAboveViewportTop || elementBelowViewportBottom);
};

EpComments.prototype.getIntValueOfCSSProperty = function ($element, property) {
  const valueString = $element.css(property);
  return parseInt(valueString) || 0;
};

EpComments.prototype.getFirstElementSelected = function () {
  let element;

  this.ace.callWithAce((ace) => {
    const rep = ace.ace_getRep();
    const line = rep.lines.atIndex(rep.selStart[0]);
    const key = `#${line.key}`;
    const padOuter = $('iframe[name="ace_outer"]').contents();
    const padInner = padOuter.find('iframe[name="ace_inner"]').contents();
    element = padInner.find(key);
  }, 'getFirstElementSelected', true);

  return element[0];
};

// Indicates if user selected some text on editor
EpComments.prototype.checkNoTextSelected = function (rep) {
  const noTextSelected = ((rep.selStart[0] === rep.selEnd[0]) &&
                          (rep.selStart[1] === rep.selEnd[1]));

  return noTextSelected;
};

// Create form to add comment
EpComments.prototype.createNewCommentFormIfDontExist = function (rep) {
  const data = this.getCommentData();

  // If a new comment box doesn't already exist, create one
  data.changeFrom = parseMultiline(this.getSelectedText(rep));
  newComment.insertNewCommentPopupIfDontExist(data, (comment, index) => {
    if (comment.changeTo) {
      data.comment.changeFrom = comment.changeFrom;
      data.comment.changeTo = comment.changeTo;
    }
    data.comment.text = comment.text;

    this.saveComment(data, rep);
  });
};

// Get a string representation of the text selected on the editor
EpComments.prototype.getSelectedText = function (rep) {
  // The selection representation looks like this if it starts with the fifth character in the
  // second line and ends at (but does not include) the third character in the eighth line:
  //     rep.selStart = [1, 4]; // 2nd line 5th char
  //     rep.selEnd = [7, 2]; // 8th line 3rd char
  const selectedTextLines = [];
  const lastLine = this.getLastLine(rep.selStart[0], rep);
  for (let lineNumber = rep.selStart[0]; lineNumber <= lastLine; ++lineNumber) {
    const line = rep.lines.atIndex(lineNumber);
    const selStartsAfterLine = rep.selStart[0] > lineNumber ||
      (rep.selStart[0] === lineNumber && rep.selStart[1] >= line.text.length);
    if (selStartsAfterLine) continue; // Nothing in this line is selected.
    const selEndsBeforeLine = rep.selEnd[0] < lineNumber ||
      (rep.selEnd[0] === lineNumber && rep.selEnd[1] <= 0);
    if (selEndsBeforeLine) continue; // Nothing in this line is selected.
    const selStartsBeforeLine = rep.selStart[0] < lineNumber || rep.selStart[1] < 0;
    const posStart = selStartsBeforeLine ? 0 : rep.selStart[1];
    const selEndsAfterLine = rep.selEnd[0] > lineNumber || rep.selEnd[1] > line.text.length;
    const posEnd = selEndsAfterLine ? line.text.length : rep.selEnd[1];
    // If the selection includes the very beginning of line, and the line has a line marker, it
    // means the line marker was selected as well. Exclude it from the selected text.
    selectedTextLines.push(
        line.text.substring((posStart === 0 && this.lineHasMarker(line)) ? 1 : posStart, posEnd));
  }
  return selectedTextLines.join('\n');
};

EpComments.prototype.getLastLine = function (firstLine, rep) {
  let lastLineSelected = rep.selEnd[0];

  if (lastLineSelected > firstLine) {
    // Ignore last line if the selected text of it it is empty
    if (this.lastLineSelectedIsEmpty(rep, lastLineSelected)) {
      lastLineSelected--;
    }
  }
  return lastLineSelected;
};

EpComments.prototype.lastLineSelectedIsEmpty = function (rep, lastLineSelected) {
  const line = rep.lines.atIndex(lastLineSelected);
  // when we've a line with line attribute, the first char line position
  // in a line is 1 because of the *, otherwise is 0
  const firstCharLinePosition = this.lineHasMarker(line) ? 1 : 0;
  const lastColumnSelected = rep.selEnd[1];

  return lastColumnSelected === firstCharLinePosition;
};

EpComments.prototype.lineHasMarker = function (line) {
  return line.lineMarker === 1;
};

// Save comment
EpComments.prototype.saveComment = async function (data, rep) {
  const res = await this._send('addComment', data);
  if (res == null) return;
  const [commentId, comment] = res;
  comment.commentId = commentId;

  this.ace.callWithAce((ace) => {
    // we should get rep again because the document might have changed..
    // details at https://github.com/ether/ep_comments/issues/133
    rep = ace.ace_getRep();
    ace.ace_performSelectionChange(rep.selStart, rep.selEnd, true);
    ace.ace_setAttributeOnSelection('comment', commentId);
  }, 'insertComment', true);

  this.setComment(commentId, comment);
  this.collectComments();
};

// commentData = {c-newCommentId123: data:{author:..., date:..., ...},
//                c-newCommentId124: data:{...}}
EpComments.prototype.saveCommentWithoutSelection = async function (padId, commentData) {
  const data = this.buildComments(commentData);
  const comments = await this._send('bulkAddComment', padId, data);
  this.setComments(comments);
  this.shouldCollectComment = true;
};

EpComments.prototype.buildComments = function (commentsData) {
  const comments = Object.entries(commentsData).map(
      ([commentId, commentData]) => this.buildComment(commentId, commentData.data));
  return comments;
};

// commentData = {c-newCommentId123: data:{author:..., date:..., ...}, ...
EpComments.prototype.buildComment = function (commentId, commentData) {
  const data = {};
  data.padId = this.padId;
  data.commentId = commentId;
  data.text = commentData.text;
  data.changeTo = commentData.changeTo;
  data.changeFrom = commentData.changeFrom;
  data.name = commentData.name;
  data.timestamp = parseInt(commentData.timestamp);

  return data;
};

EpComments.prototype.getMapfakeComments = function () {
  return this.mapFakeComments;
};

// commentReplyData = {c-reply-123:{commentReplyData1}, c-reply-234:{commentReplyData1}, ...}
EpComments.prototype.saveCommentReplies = async function (padId, commentReplyData) {
  const data = this.buildCommentReplies(commentReplyData);
  const replies = await this._send('bulkAddCommentReplies', padId, data);
  // _send() resolves to {} on its 5s timeout, so guard with Array.isArray
  // rather than a truthy check ({} is truthy and has no .forEach). Mirrors the
  // no-op-on-non-collection behaviour the former _.each gave here.
  (Array.isArray(replies) ? replies : []).forEach((reply) => {
    this.setCommentReply(reply);
  });
  this.shouldCollectComment = true; // force collect the comment replies saved
};

EpComments.prototype.buildCommentReplies = function (repliesData) {
  const replies = Object.values(repliesData).map((replyData) => this.buildCommentReply(replyData));
  return replies;
};

// take a replyData and add more fields necessary. E.g. 'padId'
EpComments.prototype.buildCommentReply = function (replyData) {
  const data = {};
  data.padId = this.padId;
  data.commentId = replyData.commentId;
  data.text = replyData.text;
  data.changeTo = replyData.changeTo;
  data.changeFrom = replyData.changeFrom;
  data.replyId = replyData.replyId;
  data.name = replyData.name;
  data.timestamp = parseInt(replyData.timestamp);

  return data;
};

// Listen for comment
EpComments.prototype.commentListen = function () {
  const socket = this.socket;
  socket.on('pushAddCommentInBulk', async () => {
    const allComments = await this.getComments();
    if (!$.isEmptyObject(allComments)) {
      // we get the comments in this format {c-123:{author:...}, c-124:{author:...}}
      // but it's expected to be {c-123: {data: {author:...}}, c-124:{data:{author:...}}}
      // in this.comments
      const commentsProcessed = {};
      Object.entries(allComments).forEach(([commentId, comment]) => {
        commentsProcessed[commentId] = {};
        commentsProcessed[commentId].data = comment;
      });
      this.comments = commentsProcessed;
      this.collectCommentsAfterSomeIntervalsOfTime(); // here we collect on the collaborators
    }
  });
};

// Listen for comment replies
EpComments.prototype.commentRepliesListen = function () {
  this.socket.on('pushAddCommentReply', async (replyId, reply) => {
    const replies = await this.getCommentReplies();
    if (!$.isEmptyObject(replies)) {
      this.commentReplies = replies;
      this.collectCommentReplies();
    }
  });
};

EpComments.prototype.updateCommentBoxText = function (commentId, commentText) {
  const $comment = this.container.parent().find(`[data-commentid='${commentId}']`);
  const textBox = this.findCommentText($comment);
  textBox.text(commentText);
};

EpComments.prototype.showChangeAsAccepted = function (commentId) {
  const self = this;

  // Get the comment
  const comment = this.container.parent().find(`[data-commentid='${commentId}']`);
  // Revert other comment that have already been accepted
  comment.closest('.sidebar-comment')
      .find('.comment-container.change-accepted').addBack('.change-accepted')
      .each(function () {
        $(this).removeClass('change-accepted');
        const cid = $(this).attr('data-commentid');
        if (self.comments[cid] && self.comments[cid].data) {
          self.comments[cid].data.changeAccepted = false;
        }
        const data = {commentId: cid, padId: self.padId};
        self._send('revertChange', data);
      });

  // this comment get accepted
  comment.addClass('change-accepted');
  // Keep the cached comment data + overview in sync (#12).
  if (this.comments[commentId] && this.comments[commentId].data) {
    this.comments[commentId].data.changeAccepted = true;
  }
  this.refreshCommentsOverview();
};

EpComments.prototype.showChangeAsReverted = function (commentId) {
  // Get the comment
  const comment = this.container.parent().find(`[data-commentid='${commentId}']`);
  comment.removeClass('change-accepted');
  // Keep the cached comment data + overview in sync (#12).
  if (this.comments[commentId] && this.comments[commentId].data) {
    this.comments[commentId].data.changeAccepted = false;
  }
  this.refreshCommentsOverview();
};

// Push comment from collaborators
EpComments.prototype.pushComment = function (eventType, callback) {
  const socket = this.socket;

  socket.on('textCommentUpdated', (commentId, commentText) => {
    this.updateCommentBoxText(commentId, commentText);
    // Keep the cached comment data + overview in sync with collaborator edits
    // (the overview renders from this.comments, not the DOM) (#12).
    this.setCommentOrReplyNewText(commentId, commentText);
    this.refreshCommentsOverview();
  });

  socket.on('commentDeleted', (commentId) => {
    this.deleteComment(commentId);
  });

  socket.on('changeAccepted', (commentId) => {
    this.showChangeAsAccepted(commentId);
  });

  socket.on('changeReverted', (commentId) => {
    this.showChangeAsReverted(commentId);
  });

  // On collaborator add a comment in the current pad
  if (eventType === 'add') {
    socket.on('pushAddComment', (commentId, comment) => {
      callback(commentId, comment);
    });
  } else if (eventType === 'addCommentReply') {
    socket.on('pushAddCommentReply', (replyId, reply) => {
      callback(replyId, reply);
    });
  }
};

/* ********************************************************************
 *                           Etherpad Hooks                           *
 ******************************************************************** */

const hooks = {

  // Init pad comments
  postAceInit: async (hookName, context) => {
    if (!pad.plugins) pad.plugins = {};
    const Comments = new EpComments(context);
    await Comments.initDone;
    pad.plugins.ep_comments_page = Comments;

    if (!$('#editorcontainerbox').hasClass('flex-layout')) {
      $.gritter.add({
        title: 'Error',
        text: 'Ep_comments_page: Please upgrade to etherpad 1.8.3 ' +
            'for this plugin to work correctly',
        sticky: true,
        class_name: 'error',
      });
    }
  },

  postToolbarInit: (hookName, args, cb) => {
    const editbar = args.toolbar;

    editbar.registerCommand('addComment', () => {
      pad.plugins.ep_comments_page.displayNewCommentForm();
    });
    return cb();
  },

  aceEditEvent: (hookName, context) => {
    if (!pad.plugins) pad.plugins = {};
    // first check if some text is being marked/unmarked to add comment to it
    const eventType = context.callstack.editEvent.eventType;
    if (eventType === 'unmarkPreSelectedTextToComment') {
      pad.plugins.ep_comments_page.preCommentMarker.handleUnmarkText(context);
    } else if (eventType === 'markPreSelectedTextToComment') {
      pad.plugins.ep_comments_page.preCommentMarker.handleMarkText(context);
    }

    if (['setup', 'setBaseText', 'importText'].includes(eventType)) return;

    // aceEditEvent fires on cursor/selection changes — keep both selection-driven
    // affordances current: the toolbar comment button's enabled-look (#96) and
    // the floating add-comment button anchored to the selection (#95).
    if (pad.plugins.ep_comments_page) {
      pad.plugins.ep_comments_page.updateAddCommentButtonState(context.rep);
      pad.plugins.ep_comments_page.updateFloatingAddCommentButton(context.rep);
    }

    if (context.callstack.docTextChanged && pad.plugins.ep_comments_page) {
      pad.plugins.ep_comments_page.setYofComments();
    }

    // some times on init ep_comments_page is not yet on the plugin list
    if (pad.plugins.ep_comments_page) {
      const commentWasPasted = pad.plugins.ep_comments_page.shouldCollectComment;
      const domClean = context.callstack.domClean;
      // we have to wait the DOM update from a fakeComment 'fakecomment-123' to a comment class
      // 'c-123'
      if (commentWasPasted && domClean) {
        pad.plugins.ep_comments_page.collectComments(() => {
          pad.plugins.ep_comments_page.collectCommentReplies();
          pad.plugins.ep_comments_page.shouldCollectComment = false;
        });
      }
    }
    return;
  },

  // Insert comments classes
  aceAttribsToClasses: (hookName, context, cb) => {
    if (context.key === 'comment' && context.value !== 'comment-deleted') {
      return cb(['comment', context.value]);
    }
    // only read marks made by current user
    if (context.key === preCommentMark.MARK_CLASS && context.value === clientVars.userId) {
      return cb([preCommentMark.MARK_CLASS, context.value]);
    }
    return cb();
  },

  aceEditorCSS: (hookName, context) => cssFiles,
};

exports.aceEditorCSS = hooks.aceEditorCSS;
exports.postAceInit = hooks.postAceInit;
exports.postToolbarInit = hooks.postToolbarInit;
exports.aceAttribsToClasses = hooks.aceAttribsToClasses;
exports.aceEditEvent = hooks.aceEditEvent;
// Re-export so the helper sees pad-wide broadcasts and refreshes our state
// when another user toggles the pad-wide checkbox.
exports.handleClientMessage_CLIENT_MESSAGE = commentsToggle.handleClientMessage_CLIENT_MESSAGE;

// Given a CSS selector and a target element (in this case pad inner)
// return the rep as an array of array of tuples IE [[[0,1],[0,2]], [[1,3],[1,5]]]
// We have to return an array of a array of tuples because there can be multiple reps
// For a given selector
// A more sane data structure might be an object such as..
/*
0:{
  xStart: 0,
  xEnd: 1,
  yStart: 0,
  yEnd: 1
},
1:...
*/
// Alas we follow the Etherpad convention of using tuples here.
const getRepFromSelector = function (selector, container) {
  const attributeManager = this.documentAttributeManager;

  const repArr = [];

  // first find the element
  const elements = container.contents().find(selector);
  // One might expect this to be a rep for the entire document
  // However what we actually need to do is find each selection that includes
  // this comment and remove it.  This is because content can be pasted
  // Mid comment which would mean a remove selection could have unexpected consequences

  $.each(elements, (index, span) => {
    // create a rep array container we can push to..
    const rep = [[], []];

    // span not be the div so we have to go to parents until we find a div
    const parentDiv = $(span).closest('div');
    // line Number is obviously relative to entire document
    // So find out how many elements before in this parent?
    const lineNumber = $(parentDiv).prevAll('div').length;
    // We can set beginning of rep Y (lineNumber)
    rep[0][0] = lineNumber;

    // We can also update the end rep Y
    rep[1][0] = lineNumber;

    // Given the comment span, how many characters are before it?

    // All we need to know is the number of characters before .foo
    /*

    <div id="boo">
      hello
      <span class='nope'>
        world
      </span>
      are you
      <span class='foo'>
        here?
      </span>
    </div>

    */
    // In the example before the correct number would be 21
    // I guess we could do prevAll each length?
    // If there are no spans before we get 0, simples!
    // Note that this only works if spans are being used, which imho
    // Is the correct container however if block elements are registered
    // It's plausable that attributes are not maintained :(
    let leftOffset = 0;

    // If the line has a lineAttribute then leftOffset should be +1
    // Get each line Attribute on this line..
    let hasLineAttribute = false;
    const attrArr = attributeManager.getAttributesOnLine(lineNumber);
    $.each(attrArr, (attrK, value) => {
      if (value[0] === 'lmkr') hasLineAttribute = true;
    });
    if (hasLineAttribute) leftOffset++;

    $(span).prevAll('span').each(function () {
      const spanOffset = $(this).text().length;
      leftOffset += spanOffset;
    });
    rep[0][1] = leftOffset;
    rep[1][1] = rep[0][1] + $(span).text().length; // Easy!
    repArr.push(rep);
  });
  return repArr;
};

// Once ace is initialized, we set ace_doInsertHeading and bind it to the context
exports.aceInitialized = (hookName, context, cb) => {
  const editorInfo = context.editorInfo;
  isHeading = isHeading.bind(context);
  editorInfo.ace_getRepFromSelector = getRepFromSelector.bind(context);
  editorInfo.ace_getCommentIdOnFirstPositionSelected =
    getCommentIdOnFirstPositionSelected.bind(context);
  editorInfo.ace_hasCommentOnSelection = hasCommentOnSelection.bind(context);
  return cb();
};
