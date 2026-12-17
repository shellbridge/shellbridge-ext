// DeepSeek (chat.deepseek.com) adapter. License-gated provider: the daemon
// refuses commands with 402 license_required until a license is activated.
window.ShellBridgeAdapter = window.ShellBridgeAdapterBase.create({
  name: 'deepseek',
  // www.deepseek.com is the marketing site. Its hero box is a textarea whose
  // send control only window.open()s chat.deepseek.com, which a scripted click
  // cannot do, so content.js hands the first prompt over through the URL
  // fragment instead of attempting a send there.
  chatUrl: 'https://chat.deepseek.com/',
  responseSelector: '.ds-markdown',
  // The composer is a plain textarea. Current builds give it no id and no
  // ds-input-wrapper card — the classes are hashed build output — and render
  // `<textarea name="search" placeholder="Message à DeepSeek">`. The product
  // name stays in the placeholder in every locale, so it is the fallback when
  // the name attribute changes.
  editorSelector: 'textarea[name="search"], textarea[placeholder*="DeepSeek" i]',
  // The send control is not a <button>: it is a div[role="button"] carrying the
  // design-system classes ds-button--primary ds-button--circle. The attachment
  // control in the same card is ds-button--iconLabelPrimary, which this cannot
  // match, and the DeepThink/Search toggles are ds-toggle-button elements.
  sendButtonSelector: 'div[role="button"].ds-button--primary',
  // An empty composer disables the send control only through this class: the
  // div has no `disabled` property and no aria-disabled, so without this the
  // adapter would click a disabled control and report "Composer did not submit".
  sendDisabledSelector: '.ds-button--disabled',
  // While a reply streams, that same primary button acts as stop, drawn with a
  // square where the idle send arrow is a path. Verified against the idle DOM
  // only: re-check the `svg rect` match when a stop-state dump is available.
  stopButtonSelector: 'div[role="button"].ds-button--primary:has(svg rect)',
});
