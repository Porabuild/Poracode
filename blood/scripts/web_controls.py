"""Version-checked ui.web patches for Poracode's typed input projection."""


def window(source, replace):
    source = replace(source, "      const flags = d.getUint8(A11Y.flags)", """
      const flags = d.getUint8(A11Y.flags)
      const bits = d.getUint16(A11Y.reserved, true)
      const field = d.getUint8(A11Y.role) === 8
      const inset = d.getUint32(A11Y.pad, true)""")
    # Low bits 0..6 follow the v0.1.4 field ABI. Application-specific
    # metadata above bit six is discriminated by the actual control role.
    source = replace(source, "        overlay: !!(flags & CTRL_OVERLAY),", """
        passive: !!(bits & 2),
        invalid: !!(flags & 64),
        multiline: field && !!(bits & 1),
        textAlign: (bits >>> 2) & 3,
        hiddenInk: field && !!(bits & 16),
        pad: field && (bits & 32) ? [inset & 255, (inset >>> 8) & 255, (inset >>> 16) & 255, inset >>> 24] : null,
        rtl: field && !!(bits & 64),
        radioGroup: field ? 0 : (bits >> 7) & 3,
        familyInput: field && !!(bits & 4096),
        callbackInput: field && !!(bits & 16384),
        expandable: !field && !!(bits & 8192),
        choiceOption: !field && !!(bits & 2048),
        rangeKind: field ? 0 : (bits >> 9) & 3,
        workspaceTab: !field && !!(bits & 8),
        commit: field && !!(bits & 128),
        editor: field && !!(bits & 256),
        collapsed: field && !!(bits & 512),
        composer: field && !!(bits & 32768),
        overlay: !!(flags & CTRL_OVERLAY),""")
    source = replace(source, "const controls = readControls(buffer, nctrl, nnames)", """
        const all = readControls(buffer, nctrl, nnames)
        const controls = all.filter(item => !item.passive)
        const labels = all.filter(item => item.passive && (item.overlay || !(flags & FLAG_MODAL)))""")
    return replace(source, "          controls,\n          surfaces,", "          controls, labels,\n          surfaces,")


def host(source, replace):
    source = 'import { installHolds } from "./compact.js";\nimport { fieldHitClip } from "./field-hit.js";\n' + source
    source = replace(source, "    const hasTabIndex =", """
    cleanups.push(installHolds(surface, ui.port, () => {releasePointer();send(ev.cancel)}, () => send()))
    const hasTabIndex =""")
    source = replace(source, "const name = c.name || c.value", "const name = input ? c.name : c.name || c.value")
    source = replace(source, "!!(c.flags & (A11Y_FLAG.expanded | A11Y_FLAG.selectable)) || c.value === 'Collapsed'",
                     "!!(c.flags & (A11Y_FLAG.expanded | A11Y_FLAG.selectable))")
    source = replace(source, "          b.placeholder = c.name", """
          const hitClip=fieldHitClip(c,frame.controls,ROLE.button,vx)
          if (b._fieldHitClip !== hitClip) { b.style.clipPath=hitClip; b._fieldHitClip=hitClip }
          b.placeholder = c.commit && !document.documentElement.hasAttribute('data-compact-layout')
            ? c.name + (/Mac|iPhone|iPad/.test(navigator.platform) ? ' (⌘⏎)' : ' (Ctrl+Enter)')
            : c.name""")
    source = replace(source, "        const desc = isPlainButton", """
        if(c.expandable || c.familyInput)b.ariaExpanded=String(!!(c.flags & A11Y_FLAG.expanded))
        if(c.callbackInput){
          b.type='url'
          b.spellcheck=false
          b.autocapitalize='off'
          b.autocomplete='off'
          b.maxLength=8192
        }
        if(c.familyInput){
          b.role='combobox'
          b.setAttribute('aria-controls','family-options')
          b.setAttribute('aria-autocomplete','list')
          b.maxLength=256
        }
        if(c.rangeKind){
          b.role='slider'
          b.ariaValueMin=c.rangeKind===1?'80':'0'
          b.ariaValueMax=c.rangeKind===1?'140':c.rangeKind===3?'2':'100'
          b.ariaValueNow=c.value
          if(c.rangeKind===3)b.removeAttribute('aria-valuetext')
          else b.ariaValueText=c.value+'%'
        }
        if(c.radioGroup){
          b.id = 'appearance-choice-'+c.id.toString(16)
          b.role='radio'
          b.ariaDisabled=String(!!(c.flags & A11Y_FLAG.readOnly))
          b.removeAttribute('aria-pressed')
          b.ariaChecked=String(!!(c.flags & A11Y_FLAG.selected))
          b.tabIndex=c.flags & A11Y_FLAG.selected ? 0 : -1
        }
        if(c.choiceOption||c.workspaceTab){
          b.id = (c.choiceOption?'choice-option-':'workspace-tab-')+c.id.toString(16)
          b.role=c.choiceOption?'option':'tab'
          b.removeAttribute('aria-pressed')
          b.ariaSelected=String(!!(c.flags & A11Y_FLAG.selected))
        }else b.removeAttribute('aria-selected')
        if(input){
          b.toggleAttribute('data-commit', c.commit)
          b.toggleAttribute('data-editor', c.editor)
          b.toggleAttribute('data-collapsed', c.collapsed)
          b.toggleAttribute('data-composer', c.composer)
          if(c.editor){b.spellcheck=false;b.autocapitalize='off';b.autocomplete='off';b.wrap='off'}
          if(c.multiline&&!c.composer&&!c.collapsed)b.enterKeyHint='enter'
        }
        const desc = isPlainButton""")
    # Chromium can dispatch focus *inside* input.select(), before publishing
    # the new range. Synchronous focus would write the previous caret back
    # over it. Read the final UTF-16 range and commit it against the same node.
    source = replace(source, """      action(focus, id)
      if (input && !b.readOnly) {
        const end = encoder.encode(b.value).length
        commit(id, EDIT_OP.select, end, end, '', b.syncEditor.rev())
      }""", """      if (!input || b.readOnly) { action(focus, id); return }
      queueMicrotask(() => {
        if (destroyed || nodes.get(id) !== b || document.activeElement !== b ||
            b.readOnly || b.disabled || b.isComposing?.()) return
        const a = encoder.encode(b.value.slice(0, b.selectionStart)).length
        const z = encoder.encode(b.value.slice(0, b.selectionEnd)).length
        const back = b.selectionDirection === 'backward'
        const compact=b.hasAttribute('data-collapsed')
        action(focus, id)
        // The mobile pill and the expanded editor have different routes.
        // Transfer focus on this gesture, before another key can be lost.
        if (compact && !b.isConnected && !destroyed &&
            (document.activeElement===document.body || document.activeElement===access.parentNode)) {
          const field=access.querySelector('textarea[data-composer]')
          if (field && !field.disabled && !access.inert) field.focus({preventScroll:true})
          return
        }
        if (nodes.get(id) === b && document.activeElement === b)
          commit(id, EDIT_OP.select, back ? z : a, back ? a : z, '', b.syncEditor.rev())
      })""")
    source = replace(source, "      if (e.target.isComposing?.()) return", """
      const field = e.target
      if (field.isComposing?.() || e.keyCode === 229) return
      if (e.key === 'Enter' && !e.shiftKey && !document.documentElement.hasAttribute('data-compact-layout') &&
          field.tagName === 'TEXTAREA' && field.hasAttribute('data-composer') &&
          document.activeElement === field && nodes.get(lastFocus) === field && !field.disabled && !field.readOnly) {
        e.preventDefault()
        if (!e.repeat) send(ev.key, 0, 13)
        return
      }""")
    source = replace(source, "  function send(type = 0,", """
    const names = document.createElement('div')
    names.className = 'semantic-text'
    surface.append(names)
    const errors = document.createElement('div')
    errors.className = 'semantic-text'
    errors.setAttribute('role','alert')
    errors.setAttribute('aria-atomic','true')
    surface.append(errors)
    const radioGroups = [1,2].map(()=>{
      const node=document.createElement('div')
      node.setAttribute('role','radiogroup')
      node.className='semantic-text'
      surface.append(node)
      return node
    })
    const choiceList=document.createElement('div')
    choiceList.id='family-options'
    choiceList.setAttribute('role','listbox')
    choiceList.className='semantic-text'
    surface.append(choiceList)
    const tabLists=[]
  function send(type = 0,""")
    return replace(source, "      sync(frame, type === ev.down)", """
      sync(frame, type === ev.down)
      for(const [index,group] of radioGroups.entries()){
        const members=frame.controls.filter(c=>c.radioGroup===index+1)
        group.hidden=members.length===0
        if(members.length){
          group.ariaLabel=members[0].value
          group.setAttribute('aria-owns',members.map(c=>'appearance-choice-'+c.id.toString(16)).join(' '))
        }
      }
      const choices=frame.controls.filter(c=>c.choiceOption)
      choiceList.hidden=!choices.length
      if(choices.length)choiceList.setAttribute('aria-owns',choices.map(item=>'choice-option-'+item.id.toString(16)).join(' '))
      const tabGroups=new Map()
      for(const tab of frame.controls){
        if(!tab.workspaceTab) continue
        if(!tabGroups.has(tab.value))tabGroups.set(tab.value,[])
        tabGroups.get(tab.value).push('workspace-tab-'+tab.id.toString(16))
      }
      while(tabLists.length>tabGroups.size)tabLists.pop().remove()
      let groupIndex=0
      for(const [name,ids] of tabGroups){
        if(tabLists.length===groupIndex){
          const list=document.createElement('div')
          list.setAttribute('role','tablist')
          list.className='semantic-text'
          surface.append(list)
          tabLists.push(list)
        }
        const list=tabLists[groupIndex++]
        list.ariaLabel=name
        list.setAttribute('aria-owns',ids.join(' '))
      }
      const problem = frame.labels.filter(label => label.invalid).map(label => label.name || label.value).join('\\n')
      if (problem !== errors.textContent) errors.textContent = problem
      errors.hidden = !problem
      const content = frame.labels.filter(label => !label.invalid).map(label => label.name || label.value).join('\\n')
      if (content !== names.textContent) names.textContent = content""")
