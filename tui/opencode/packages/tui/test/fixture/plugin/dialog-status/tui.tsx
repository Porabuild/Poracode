import { Plugin } from "@opencode/plugin/tui"

export default Plugin.define({
  id: "fixture.dialog-status",
  setup(context) {
    context.ui.slot({ append: "home.footer", render: () => <text>Plugin ready</text> })
    context.ui.slot({ append: "dialog.status", render: () => <text>2 repositories</text> })
  },
})
