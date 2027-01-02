"""Version-checked ui.web patches for Poracode's typed input projection."""


# UPSTREAM(blood/web-selection): preserve pending DOM caret/drag selection across unchanged Blood frames.
def editor(source, replace):
    source = replace(
        source,
        "  let composing = false, canceledComposition = false, reparenting = false, current = '', anchor = 0, caret = 0, rev = 0n",
        "  let composing = false, canceledComposition = false, reparenting = false, wasFocused = false, current = '', anchor = 0, caret = 0, rev = 0n",
    )
    return replace(
        source,
        """  const applySync = (value, focused, nextRev, nextAnchor, nextCaret, updateSelection = true) => {
    current = value
    if (b.value !== current) b.value = current
    rev = nextRev
    if (!focused) return
    anchor = nextAnchor
    caret = nextCaret
    if (!updateSelection || b.readOnly) return""",
        """  const applySync = (value, focused, nextRev, nextAnchor, nextCaret, updateSelection = true) => {
    const keepDomSelection =
      wasFocused && focused && b.value === value && value === current &&
      nextRev === rev && nextAnchor === anchor && nextCaret === caret
    current = value
    if (b.value !== current) b.value = current
    rev = nextRev
    wasFocused = focused
    if (!focused) return
    anchor = nextAnchor
    caret = nextCaret
    if (!updateSelection || b.readOnly || keepDomSelection) return""",
    )


# UPSTREAM(blood/web-multiline): window decodes typed editor, placeholder and private field bits.
def window(source, replace):
    source = 'import { editMenuPort } from "./edit-context-menu.js";\n' + source
    source = replace(source,"function readControls(buffer, count, nameBytes)","function readControls(buffer, count, nameBytes, textBytes)")
    source = replace(source,"readControls(buffer, nctrl, nnames)","readControls(buffer, nctrl, nnames, ntext)")
    source = replace(source,"      if (at + len > nameBytes || vat + vlen > nameBytes) throw Error('Invalid name range')","""
      const placeholder = !!(d.getUint16(A11Y.reserved,true) & 2048) && d.getUint8(A11Y.role) === 8
      if (at + len > nameBytes || vat + vlen > (placeholder ? textBytes : nameBytes)) throw Error('Invalid name range')""")
    source = replace(source,"        value: decoder.decode(new Uint8Array(buffer, planes.names.ptr + vat, vlen)),","""
        secondary: field && !!(reserved & 1024),
        placeholder: placeholder ? decoder.decode(new Uint8Array(buffer, planes.text.ptr + vat, vlen)) : '',
        value: placeholder ? '' : decoder.decode(new Uint8Array(buffer, planes.names.ptr + vat, vlen)),""")
    source = replace(source, "    get dead() { return dead },", """    editMenu: editMenuPort(portExports, handle, guard, (size) => {
      ensurePlane(planes.input, size)
      return planes.input.ptr
    }),
    get dead() { return dead },""")
    source = replace(source, "      const padWord = d.getUint32(A11Y.pad, true)", """
      const padWord = d.getUint32(A11Y.pad, true)
      const field = d.getUint8(A11Y.role) === 8""")
    # Low bits 0..6 and the passive label projection belong to the pinned
    # adapter. The application discriminates the remaining bits by role.
    return replace(source, "        overlay: !!(flags & CTRL_OVERLAY),", """
        visibleCaption: !field && padWord === 0x43410000,
        mobileWordmark: !field && padWord === 0x484d0000,
        floatingCircle: !field && padWord === 0x46430000,
        splitHandle: !field && (padWord >>> 16) === 0x5350,
        splitDragging: !field && padWord === 0x53500001,
        projectGlyph: !field && (padWord >>> 16) === 0x4943,
        requestControl: !field && (padWord >>> 16) === 0x5152,
        requestTabStop: (padWord & 1) !== 0,
        radioGroup: field ? 0 : ((reserved >> 7) & 3) | ((reserved >> 10) & 4),
        familyInput: field && !(reserved & 8193) && !!(reserved & 4096),
        resizableArea: field && (reserved & 12289) === 4097,
        glyphSearch: field && (reserved & 24576) === 24576,
        requestInput: field && (reserved & 24576) === 8192,
        privateAnswer: field && (reserved & 12288) === 12288,
        callbackInput: field && (reserved & 24576) === 16384,
        noticeRole: !field && (reserved & 2) ? reserved & 1024 ? 'alert' : reserved & 4096 ? 'status' : '' : '',
        noticeOwner: !field && (reserved & 2) && (reserved & 5120) ? d.getBigUint64(A11Y.parent, true) : null,
        heading: !field && !!(reserved & 2) && !!(reserved & 512),
        progressImage: !field && !!(reserved & 2) && !!(reserved & 16384),
        regionLabel: !field && (reserved & 8194) === 8194,
        regionOwner: !field && (reserved & 258) === 258 ? d.getBigUint64(A11Y.parent, true) : null,
        menuCommand: !field && !!(reserved & 32768),
        menuRadio: !field && !(reserved & 2) && !!(reserved & 16384),
        expandable: !field && !!(reserved & 8192),
        choiceOption: !field && !!(reserved & 2048),
        rangeKind: field ? 0 : (reserved >> 9) & 3,
        workspaceTab: !field && !!(reserved & 8),
        scriptArea: field && (reserved & 12417) === 4225,
        commit: field && !(reserved & 4096) && !!(reserved & 128),
        editor: field && !!(reserved & 256),
        collapsed: field && !!(reserved & 512),
        composer: field && !!(reserved & 32768),
        overlay: !!(flags & CTRL_OVERLAY),""")


def host(source, replace):
    # UPSTREAM(blood/web-secondary-click): Route surface secondary presses through HostEvent.mods and leave DOM editing to the edit menu.
    source = replace(source, "  function point(type, e) {", """  // Latch the initiating button through pointer capture and chorded releases.
  let pointerButton = 0
  const secondaryClick = e => e.button === 2 ||
    (e.button === 0 && e.ctrlKey && /Mac|iPhone|iPad/.test(navigator.platform))
  function point(type, e, button = 0) {""")
    source = replace(source, "    send(type, 0, pt[0], pt[1])", "    send(type, button, pt[0], pt[1])")
    source = replace(source, "if (!point(ev.up, e))", "if (!point(ev.up, e, pointerButton))")
    source = replace(source, "      if (pointer !== null || e.button !== 0 || !e.isPrimary) return",
                     """      if (pointer !== null || !e.isPrimary || (e.button !== 0 && e.button !== 2)) return
      const secondary = secondaryClick(e)
      if (secondary && isEditableTarget(e.target)) return
      pointerButton = secondary ? 1 << 16 : 0 // Blood Right at UI_BUTTON_SHIFT""")
    source = replace(source, "send(ev.down, 0, pt[0], pt[1])", "send(ev.down, pointerButton, pt[0], pt[1])")
    source = replace(source, "    listen(surface, 'pointerup', onPointerUp)", """    listen(surface, 'contextmenu', e => {
      if (!tornDown && secondaryClick(e) && !isEditableTarget(e.target)) e.preventDefault()
    })
    listen(surface, 'pointerup', onPointerUp)""")

    source = 'import { installHolds } from "./compact.js";\nimport { installEditContextMenu } from "./edit-context-menu.js";\nimport { fieldHitClip } from "./field-hit.js";\n' + source
    # Refresh the name when one dialog directly replaces another, and
    # keep the host fallback for untitled sheets and caller-named layers.
    source = replace(source, "      const focusMoved = nextFocus !== prevFocus", """
      if (wantModal && prevOverlayAriaLabel === null && accessOverlay.getAttribute?.('aria-labelledby') == null) {
        const heading = frame.labels?.find(label => label.heading && label.overlay)
        const title = heading?.name || heading?.value || 'Dialog'
        if (accessOverlay.getAttribute?.('aria-label') !== title) accessOverlay.setAttribute?.('aria-label',title)
      }
      const focusMoved = nextFocus !== prevFocus""")
    source = replace(source, "    const hasTabIndex =", """
    cleanups.push(installHolds(surface, ui.port, () => {releasePointer();send(ev.cancel)}, () => send()))
    editMenu = installEditContextMenu(surface, ui.editMenu, () => send())
    cleanups.push(() => editMenu?.close())
    const hasTabIndex =""")
    source = replace(source, "const name = c.name || c.value", "const name = input ? c.name : c.name || c.value")
    source = replace(source, "!!(c.flags & (A11Y_FLAG.expanded | A11Y_FLAG.selectable)) || c.value === 'Collapsed'",
                     "!!(c.flags & (A11Y_FLAG.expanded | A11Y_FLAG.selectable))")
    # UPSTREAM(blood/web-multiline): host keeps private answers in password controls while the editor owns the document.
    source = replace(source, "const multiline = input && c.multiline", "const multiline = input && c.multiline && !c.privateAnswer")
    # UPSTREAM(blood/web-hit-clip): host applies the clip to the current field without changing its layout.
    source = replace(source, """          const placeholder = readOnly ? '' : (c.name ?? '')
          if (b.placeholder !== placeholder) b.placeholder = placeholder""", """          const hitClip=fieldHitClip(c,frame.controls,ROLE.button,vx)
          if (b._fieldHitClip !== hitClip) { b.style.clipPath=hitClip; b._fieldHitClip=hitClip }
          b.toggleAttribute('data-search-hint', !c.multiline && !!c.placeholder)
          const placeholder = readOnly ? '' : (c.commit && !document.documentElement.hasAttribute('data-compact-layout')
            ? c.name + (/Mac|iPhone|iPad/.test(navigator.platform) ? ' (⌘⏎)' : ' (Ctrl+Enter)')
            : c.placeholder || c.name || '')
          if (b.placeholder !== placeholder) b.placeholder = placeholder""")
    # UPSTREAM(blood/web-semantic-roles): host restores typed group, tab, slider and option semantics.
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
        if(!input && (c.visibleCaption || b.hasAttribute('data-visible-caption'))){
          b.toggleAttribute('data-visible-caption',!!c.visibleCaption)
          const caption=c.visibleCaption?c.value:''
          if (b.textContent !== caption) b.textContent=caption
        }
        if(!input) {
          b.toggleAttribute('data-mobile-wordmark',!!c.mobileWordmark)
          b.toggleAttribute('data-floating-circle',!!c.floatingCircle)
        }
        if(c.splitDragging)b.dataset.dragging='true'
        else if(b.hasAttribute('data-dragging'))b.removeAttribute('data-dragging')
        if(c.splitHandle){
          b.role='separator'
          b.ariaOrientation='horizontal'
          b.ariaValueMin='20'
          b.ariaValueMax='80'
          b.ariaValueNow=c.value
          b.ariaValueText=c.value+'%'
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
          b.ariaDisabled=String(b.disabled || !!(c.flags & A11Y_FLAG.readOnly))
          b.removeAttribute('aria-pressed')
          b.ariaChecked=String(!!(c.flags & A11Y_FLAG.selected))
          b.tabIndex=c.flags & A11Y_FLAG.selected ? 0 : -1
        }
        if(c.menuRadio || c.menuCommand){
          b.id='project-option-'+c.id.toString(16)
          b.role=c.menuCommand?'menuitem':'menuitemradio'
          b.removeAttribute('aria-pressed')
          if(c.menuRadio) b.ariaChecked=String(!!(c.flags & A11Y_FLAG.selected))
          else b.removeAttribute('aria-checked')
        }
        if(c.projectGlyph){
          b.toggleAttribute('data-project-glyph',true)
          b.tabIndex=c.requestTabStop ? 0 : -1
          b.title=c.value
          b.ariaPressed=String(!!(c.flags & A11Y_FLAG.selected))
        }
        if(c.requestControl){
          b.toggleAttribute('data-request-control',true)
          b.tabIndex=c.requestTabStop ? 0 : -1
          if(c.posInSet > 0 && c.posInSet < 10)b.setAttribute('aria-keyshortcuts',String(c.posInSet))
          else b.removeAttribute('aria-keyshortcuts')
          if(c.choiceOption) {
            b.setAttribute('aria-posinset',String(c.posInSet))
            b.setAttribute('aria-setsize',String(c.setSize))
          }
        }
        if(c.choiceOption||c.workspaceTab){
          b.id = (c.choiceOption?'choice-option-':'workspace-tab-')+c.id.toString(16)
          b.role=c.choiceOption?'option':'tab'
          b.removeAttribute('aria-pressed')
          b.ariaSelected=String(!!(c.flags & A11Y_FLAG.selected))
        }else b.removeAttribute('aria-selected')
        if(input){
          b.toggleAttribute('data-project-icon-search', c.glyphSearch)
          b.toggleAttribute('data-request', c.requestInput)
          if(c.privateAnswer) {
            b.type='password'
            b.spellcheck=false
            b.autocapitalize='off'
            b.autocomplete='off'
          }
          b.toggleAttribute('data-commit', c.commit)
          b.toggleAttribute('data-script-area', c.scriptArea)
          b.toggleAttribute('data-secondary', c.secondary)
          b.toggleAttribute('data-editor', c.editor)
          b.toggleAttribute('data-collapsed', c.collapsed)
          b.toggleAttribute('data-composer', c.composer)
          if(c.editor){b.spellcheck=false;b.autocapitalize='off';b.autocomplete='off';b.wrap='off'}
          if(c.multiline&&!c.composer&&!c.collapsed)b.enterKeyHint='enter'
        }
        const desc = !c.visibleCaption && !c.splitHandle && isPlainButton""")
    # UPSTREAM(blood/web-semantic-roles): host keeps the renderer's default switch cursor even when links use the pointer cursor.
    source = replace(source,
        "  if (hit.role === ROLE.textField) return 'text'",
        """  if (hit.role === ROLE.textField) return 'text'
  if (hit.role === ROLE.switch && hit.value && hit.value !== 'mixed') return 'default'""")
    # UPSTREAM(blood/web-multiline): host forwards hover to the field paint plane without handing text selection to the canvas.
    source = replace(source,
        "      if (isInputElement(e.target)) { cancelMove(); updateCursor(lastFrame); return }",
        """      if (isInputElement(e.target)) {
        cancelMove()
        if (e.isPrimary && !e.buttons && pointer === null && !e.target.isComposing?.())
          send(ev.move, 0, pt[0], pt[1])
        updateCursor(lastFrame)
        return
      }""")
    # UPSTREAM(blood/web-selection): host defers synchronization until the DOM has established the selection.
    # Chromium can dispatch focus *inside* input.select(), before publishing
    # the new range. Synchronous focus would write the previous caret back
    # over it. Read the final UTF-16 range and commit it against the same node.
    source = replace(source, """      action(focus, id)
      if (input && !destroyed && nodes.get(id) === b && !b.readOnly && !b.isComposing?.()) {
        const end = encoder.encode(b.value).length
        const selectAll = (!pointerMode || postBlur)
          && (fromTab || (preSelectedAll && b.value === preValue))
        commit(id, EDIT_OP.select, selectAll ? 0 : end, end, '', b.syncEditor.rev())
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
        if (nodes.get(id) === b && document.activeElement === b) {
          const end = encoder.encode(b.value).length
          const selectAll = (!pointerMode || postBlur)
            && (fromTab || (preSelectedAll && b.value === preValue))
          const anchor = selectAll && a === z ? 0 : (back ? z : a)
          const caret = selectAll && a === z ? end : (back ? a : z)
          commit(id, EDIT_OP.select, anchor, caret, '', b.syncEditor.rev())
        }
      })""")
    source = replace(source, """      if (isNodeComposing(e.target) || e.keyCode === 229) {
        noteTab(false)
        return
      }""", """      const field = e.target
      if (isNodeComposing(field) || e.keyCode === 229) {
        noteTab(false)
        return
      }
      if (e.key === 'Enter' && field.hasAttribute?.('data-request') &&
          document.activeElement === field && nodes.get(lastFocus) === field &&
          !field.disabled && !field.readOnly && (!e.shiftKey || field.type === 'password')) {
        noteTab(false)
        e.preventDefault()
        if (!e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) send(ev.key, 0, 13)
        return
      }
      if (e.key === 'Enter' && !e.shiftKey && !document.documentElement.hasAttribute('data-compact-layout') &&
          field.tagName === 'TEXTAREA' && field.hasAttribute?.('data-composer') &&
          document.activeElement === field && nodes.get(lastFocus) === field && !field.disabled && !field.readOnly) {
        noteTab(false)
        e.preventDefault()
        if (!e.repeat) send(ev.key, 0, 13)
        return
      }""")
    # UPSTREAM(blood/web-semantic-roles): host exposes headings, alerts and progress images from the passive labels.
    source = replace(source, "  function send(type = 0,", """
    let editMenu = null
    const regions=new Map()
    const names = document.createElement('div')
    names.className = 'semantic-text'
    surface.append(names)
    const errors = document.createElement('div')
    errors.className = 'semantic-text'
    errors.setAttribute('role','alert')
    errors.setAttribute('aria-atomic','true')
    surface.append(errors)
    const radioGroups = [1,2,3,4,5].map(()=>{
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
    const progressImages=[]
    const notices=new Map()
    let lastHeadingPositions = null
    const projectMenu=document.createElement('div')
    projectMenu.setAttribute('role','menu')
    projectMenu.className='semantic-text'
    surface.append(projectMenu)
    const tabLists=[]
  function send(type = 0,""")
    return replace(source, "      sync(frame, type === ev.down)", """
      sync(frame, type === ev.down)
      editMenu?.drain()
      for(const [index,group] of radioGroups.entries()){
        const members=frame.controls.filter(c=>c.radioGroup===index+1)
        group.hidden=members.length===0
        if(members.length){
          group.ariaLabel=members[0].value
          group.setAttribute('aria-owns',members.map(c=>'appearance-choice-'+c.id.toString(16)).join(' '))
        }
      }
      const projects=frame.controls.filter(c=>c.menuRadio || c.menuCommand)
      projectMenu.hidden=!projects.length
      if(projects.length)projectMenu.setAttribute('aria-owns',projects.map(item=>'project-option-'+item.id.toString(16)).join(' '))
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
      const indicators=frame.labels.filter(label=>label.progressImage)
      while(progressImages.length>indicators.length)progressImages.pop().remove()
      for(const [index,indicator] of indicators.entries()){
        if(!progressImages[index]){
          const image=document.createElement('span')
          image.className='semantic-text'
          image.setAttribute('role','img')
          surface.append(image)
          progressImages.push(image)
        }
        progressImages[index].ariaLabel=indicator.name || indicator.value
      }
      // Keep one live region per owner. The title and message arrive
      // as separate text nodes, and hover frames must never reannounce.
      const currentNotices=new Map()
      for(const label of frame.labels){
        if(!label.noticeRole || label.invalid)continue
        const part=label.name || label.value
        const old=currentNotices.get(label.noticeOwner)
        if(old)old.text+='\\n'+part
        else currentNotices.set(label.noticeOwner,{role:label.noticeRole,text:part})
      }
      for(const [owner,node] of notices)if(!currentNotices.has(owner)){
        node.remove()
        notices.delete(owner)
      }
      for(const [owner,{role,text}] of currentNotices){
        let node=notices.get(owner)
        if(!node || node.getAttribute('role')!==role){
          node?.remove()
          node=document.createElement('span')
          node.className='semantic-text'
          node.setAttribute('role',role)
          node.setAttribute('aria-atomic','true')
          surface.append(node)
          notices.set(owner,node)
        }
        if(node.textContent!==text)node.textContent=text
      }
      // A labelled dock owns its visible text exactly once. Keep the
      // landmark stable while its values change or focus moves.
      const currentRegions=new Map()
      for(const row of frame.labels){
        if(row.regionLabel)currentRegions.set(row.id,{name:row.name || row.value,parts:[]})
        else if(row.regionOwner!=null)currentRegions.get(row.regionOwner)?.parts.push(row.name || row.value)
      }
      for(const [id,node] of regions)if(!currentRegions.has(id)){node.remove();regions.delete(id)}
      for(const [id,region] of currentRegions){
        let node=regions.get(id)
        if(!node){
          node=document.createElement('section')
          node.className='semantic-text'
          node.setAttribute('role','region')
          surface.append(node)
          regions.set(id,node)
        }
        if(node.ariaLabel!==region.name)node.ariaLabel=region.name
        const value=region.parts.join('\\n')
        if(node.textContent!==value){
          node.replaceChildren(...region.parts.flatMap((part,i)=>{
            const span=document.createElement('span')
            span.textContent=part
            return i===0 ? [span] : ['\\n',span]
          }))
        }
      }
      // Preserve text order and the actual heading roles exported by ui.
      // Keep stable nodes while the view is painting the same labels.
      const labels = frame.labels.filter(label => !label.invalid && !label.progressImage && !label.noticeRole &&
        !label.regionLabel && !currentRegions.has(label.regionOwner))
      const content = labels.map(label => label.name || label.value).join('\\n')
      const positions = labels.flatMap((label,i)=>label.heading ? [i] : []).join(',')
      if(content !== names.textContent || lastHeadingPositions !== positions) {
        lastHeadingPositions=positions
        if(!positions) names.textContent=content
        else {
          const fragment=document.createDocumentFragment()
          const chunk=[]
          for(const [i,label] of labels.entries()){
            const value=label.name || label.value
            if(i)chunk.push('\\n')
            if(!label.heading){chunk.push(value);continue}
            if(chunk.length)fragment.append(chunk.join(''))
            chunk.length=0
            const heading=document.createElement('span')
            heading.setAttribute('role','heading')
            heading.setAttribute('aria-level','1')
            heading.textContent=value
            fragment.append(heading)
          }
          if(chunk.length)fragment.append(chunk.join(''))
          names.replaceChildren(fragment)
        }
      }""")
