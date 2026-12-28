/** The clipboard did not take the text. */
export class NoClipboard extends Error {
  constructor(readonly why: 'clipboard changed' | 'clipboard refused') { super(why); }
}

/** Puts a text that is still read on the clipboard. The clipboard takes the press and not the moment when the text is there, so it is given the promise. It refuses that one when somebody copied something else meanwhile, and what they copied stays: there is no second write. Only a clipboard that knows no promise gets the text itself. It stands in no field of the page, not for a moment: it can be a Secret. */
export async function copyLater(text: Promise<string>): Promise<void> {
  let came = false;
  const holds = typeof ClipboardItem === 'function' && typeof navigator.clipboard?.write === 'function';
  try {
    await (holds
      ? navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((value) => { came = true; return new Blob([value], { type: 'text/plain' }); }) })])
      : text.then((value) => navigator.clipboard.writeText(value)));
  } catch (error) {
    // A refusal before the text was there is of the press, for example without the focus.
    const afterwards = came;
    // Without a text its own reason is told.
    await text;
    // The press allowed the write. Then it is refused when something else was copied meanwhile.
    throw new NoClipboard(afterwards && error instanceof DOMException && error.name === 'NotAllowedError' ? 'clipboard changed' : 'clipboard refused');
  }
}
