// Server-side entry. The marketplace UI lives in the GUI half (gui/);
// this entry only lets the plugin load cleanly on the server side.
// (No @opencode/plugin import on purpose: the plugin works with zero dependencies.)
export default {
  id: "opencode-market",
  setup() {},
}
