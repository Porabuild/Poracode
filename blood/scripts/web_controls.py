"""Version-checked ui.web patches for Poracode's typed input projection."""


def window(source, replace):
    source = replace(source, "        overlay: !!(flags & CTRL_OVERLAY),", """
        multiline: (d.getUint16(A11Y.reserved, true) & 1) !== 0,
        leading: (d.getUint16(A11Y.reserved, true) & 4) !== 0,
        passive: (d.getUint16(A11Y.reserved, true) & 2) !== 0,
        overlay: !!(flags & CTRL_OVERLAY),""")
    source = replace(source, "const controls = readControls(buffer, nctrl, nnames)", """
        const all = readControls(buffer, nctrl, nnames)
        const controls = all.filter(item => !item.passive)
        const labels = all.filter(item => item.passive && (item.overlay || !(flags & FLAG_MODAL)))""")
    return replace(source, "          controls,\n          surfaces,", "          controls, labels,\n          surfaces,")


def host(source, replace):
    # The published ABI omits multiline targets. Retain the package's native
    # IME, selection, clipboard, browser-focus and undo implementation.
    source = replace(source, "const isInputElement = node => !!node && (typeof HTMLInputElement !== 'undefined' ? node instanceof HTMLInputElement : node.tagName === 'INPUT')",
                     "const isInputElement = node => node?.tagName === 'INPUT' || node?.tagName === 'TEXTAREA'")
    source = replace(source, "function create(id, input) {", "function create(id, input, multiline) {")
    source = replace(source, "document.createElement(input ? 'input' : 'button')",
                     "document.createElement(multiline ? 'textarea' : input ? 'input' : 'button')")
    source = replace(source, "b ??= create(c.id, input)", "b ??= create(c.id, input, c.multiline)")
    source = replace(source, "if (b && input !== isInputElement(b))",
                     "if (b && (input !== isInputElement(b) || (b.tagName === 'TEXTAREA') !== c.multiline))")
    source = replace(source, "          return commit(cid, op, anchor, caret, text, basis)", """
          if (lastFocus !== id && document.activeElement === b && b.isConnected && !b.disabled && !b.readOnly) {
            action(focus, id)
            if (nodes.get(id) !== b || lastFocus !== id) return false
          }
          return commit(cid, op, anchor, caret, text, basis)""")
    source = replace(source, "      if (e.target.isComposing?.()) return", """
      const field = e.target
      if (field.isComposing?.() || e.keyCode === 229) return
      if (e.key === 'Enter' && !e.shiftKey && field.tagName === 'TEXTAREA' &&
          document.activeElement === field && nodes.get(lastFocus) === field && !field.disabled && !field.readOnly) {
        e.preventDefault()
        if (!e.repeat) send(ev.key, 0, 13)
        return
      }""")
    source = replace(source, "  function send(type = 0,", """
    const names = document.createElement('div')
    names.className = 'semantic-text'
    surface.append(names)
  function send(type = 0,""")
    return replace(source, "      sync(frame, type === ev.down)", """
      sync(frame, type === ev.down)
      const content = frame.labels.map(label => label.name || label.value).join('\\n')
      if (content !== names.textContent) names.textContent = content""")
