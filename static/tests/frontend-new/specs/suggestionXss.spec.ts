import {expect, test} from '@playwright/test';
import {getPadBody, getPadOuter}
    from 'ep_etherpad-lite/tests/frontend-new/helper/padHelper';
import {aNewCommentsPad, addCommentToLine} from '../helper/comments';

// Pad text and suggestion values are user-controlled. They must only ever be
// treated as text: ticking "Include suggested change" on a reply copies the
// commented pad text into the form, and accepting/reverting a suggestion writes
// a value back into the pad. Neither may parse it as HTML.
const flag = '__epCommentsSuggestXss';
const payload = `<img src=x onerror="top.${flag}=1">`;

const xssFired = async (page: import('@playwright/test').Page) =>
  page.evaluate((f) => Boolean((window as any)[f]), flag);

const typeLine = async (page: import('@playwright/test').Page, text: string) => {
  const inner = await getPadBody(page);
  await inner.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  await page.keyboard.type(text);
  await expect.poll(async () =>
    (await inner.locator('div').first().textContent())?.trim()).toBe(text);
};

const showComment = async (page: import('@playwright/test').Page, commentId: string) => {
  const outer = await getPadOuter(page);
  await outer.locator(`#${commentId}`).first().hover();
  await expect.poll(async () =>
    outer.locator(`#${commentId}.full-display`).count()).toBeGreaterThan(0);
  return outer;
};

test.describe('ep_comments_page - suggestion values are text, not HTML', () => {
  test.beforeEach(async ({page}) => {
    test.setTimeout(60_000);
    await aNewCommentsPad(page);
  });

  test('reply "Include suggested change" shows pad text literally', async ({page}) => {
    await typeLine(page, payload);
    const commentId = await addCommentToLine(page, 0, 'a comment');
    const outer = await showComment(page, commentId);

    const replyForm = outer.locator(`#${commentId} form.new-comment`).first();
    // The suggestion controls only show once the reply input is focused.
    await replyForm.locator('.comment-content').click();
    await replyForm.locator('.label-suggestion-checkbox').first().click();
    const fromValue = replyForm.locator('.from-value').first();
    await expect(fromValue).toBeVisible();
    // Give a would-be onerror handler time to run.
    await page.waitForTimeout(500);
    expect(await xssFired(page)).toBe(false);
    expect(await fromValue.locator('img').count()).toBe(0);
    expect(await fromValue.textContent()).toBe(payload);
  });

  test('accepting and reverting a markup-like suggestion writes text', async ({page}) => {
    const inner = await getPadBody(page);
    const original = 'original line text';
    await typeLine(page, original);
    const commentId = await addCommentToLine(page, 0, 'a comment', payload);
    const outer = await showComment(page, commentId);

    await outer.locator(`#${commentId} .approve-suggestion-btn`).first().click();
    await expect.poll(async () =>
      (await inner.locator('div').first().textContent())?.trim()).toBe(payload);
    expect(await inner.locator('div').first().locator('img').count()).toBe(0);

    await showComment(page, commentId);
    await outer.locator(`#${commentId} .revert-suggestion-btn`).first().click();
    await expect.poll(async () =>
      (await inner.locator('div').first().textContent())?.trim()).toBe(original);

    await page.waitForTimeout(500);
    expect(await xssFired(page)).toBe(false);
  });

  // A <textarea> value uses lone LF line breaks. 11.1.42 only turned \r\n / \r
  // into <br>, so a LF suggestion was written as one text node and ace stored
  // it as a single line (the LF collapses to a space). Pin that exact result so
  // the text-node rewrite keeps normal behaviour identical.
  test('accepting a multi-line suggestion keeps the 11.1.42 result', async ({page}) => {
    const inner = await getPadBody(page);
    await inner.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await page.keyboard.type('first');
    await page.keyboard.press('Enter');
    await page.keyboard.type('second');
    await expect.poll(async () => inner.locator('div').count()).toBe(2);
    const commentId = await addCommentToLine(page, 0, 'a comment', 'line one\nline two');
    const outer = await showComment(page, commentId);
    expect(await outer.locator(`#${commentId} .to-value`).first().textContent())
        .toBe('line one\nline two');
    await outer.locator(`#${commentId} .approve-suggestion-btn`).first().click();
    await expect.poll(async () => inner.locator('div').allTextContents())
        .toEqual(['line one line two', 'second']);
  });
});
