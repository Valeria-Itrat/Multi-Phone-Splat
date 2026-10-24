'use strict';

// Render menus inside the document so they also work in embedded webviews.
// Native controls remain the source of values and change events for the pages.
window.atgsControls = (() => {
  const controls = new Map();
  let opened;

  function enhance(source) {
    const editable = source.tagName === 'INPUT';
    const options = editable ? document.getElementById(source.getAttribute('list')) : source;
    const wrapper = document.createElement('span');
    wrapper.className = 'atgs-choice';
    source.before(wrapper);
    wrapper.append(source);
    const control = editable ? source : document.createElement('button');
    const toggle = editable ? document.createElement('button') : control;
    toggle.type = 'button';
    toggle.className = editable ? 'atgs-choice-toggle' : 'atgs-choice-button';
    if (!editable) {
      source.hidden = true;
      source.tabIndex = -1;
      control.id = source.id + '-control';
      wrapper.append(control);
    } else {
      source.removeAttribute('list');
      source.autocomplete = 'off';
      toggle.textContent = '▾';
      toggle.tabIndex = -1;
      wrapper.append(toggle);
    }
    const label = source.closest('label');
    const name = source.getAttribute('aria-label') || (label && Array.from(label.childNodes).filter(node => node.nodeType === 3).map(node => node.textContent).join(' ').trim()) || source.id;
    // Associate labels with the visible control, not the hidden select.
    if (label) label.htmlFor = control.id;
    control.setAttribute('aria-label', name);
    control.setAttribute('role', 'combobox');
    control.setAttribute('aria-haspopup', 'listbox');
    control.setAttribute('aria-expanded', 'false');
    if (editable) control.setAttribute('aria-autocomplete', 'list');
    toggle.setAttribute('aria-label', editable ? 'Show ' + name.toLowerCase() + ' options' : name);

    const menu = document.createElement('div');
    menu.id = source.id + '-options';
    menu.className = 'atgs-choice-menu';
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', name);
    menu.hidden = true;
    menu.setAttribute('popover', 'manual');
    document.body.append(menu);
    control.setAttribute('aria-controls', menu.id);
    let rows = [], active = -1, filter = '', prefix = '', typedAt = 0, signature = '';
    const allRows = () => Array.from(options.options).map(o => ({ value: o.value, label: o.label || o.textContent || o.value, disabled: o.disabled }));

    function position() {
      const rect = wrapper.getBoundingClientRect(), height = window.innerHeight, width = window.innerWidth;
      const below = height - rect.bottom - 8, above = rect.top - 8;
      const up = below < Math.min(250, menu.scrollHeight) && above > below;
      menu.style.width = Math.min(Math.max(rect.width, 180), width - 16) + 'px';
      menu.style.left = Math.max(8, Math.min(rect.left, width - parseFloat(menu.style.width) - 8)) + 'px';
      menu.style.maxHeight = Math.max(60, Math.min(300, up ? above : below)) + 'px';
      menu.style.top = up ? 'auto' : rect.bottom + 4 + 'px';
      menu.style.bottom = up ? height - rect.top + 4 + 'px' : 'auto';
    }
    function highlight(index) {
      active = index;
      Array.from(menu.children).forEach((item, i) => item.classList.toggle('active', i === active));
      const item = menu.children[active];
      if (item) { control.setAttribute('aria-activedescendant', item.id); item.scrollIntoView({ block: 'nearest' }); }
      else control.removeAttribute('aria-activedescendant');
    }
    function render() {
      const previous = rows[active]?.value;
      rows = allRows().filter(row => !editable || !filter || (row.label + ' ' + row.value).toLowerCase().includes(filter));
      menu.replaceChildren(...rows.map((row, index) => {
        const item = document.createElement('div');
        item.id = menu.id + '-' + index;
        item.className = 'atgs-choice-option';
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(row.value === source.value));
        item.setAttribute('aria-disabled', String(row.disabled));
        const title = document.createElement('span');
        title.textContent = row.label;
        item.append(title);
        if (editable && row.value !== row.label) { const detail = document.createElement('small'); detail.textContent = row.value; item.append(detail); }
        item.addEventListener('pointerdown', e => e.preventDefault());
        item.addEventListener('click', () => choose(index));
        return item;
      }));
      if (!rows.length) { const empty = document.createElement('div'); empty.className = 'atgs-choice-empty'; empty.textContent = editable ? 'No matching saved paths. You can paste a path.' : 'No options available.'; menu.append(empty); }
      const preferred = rows.findIndex(row => !row.disabled && row.value === (previous ?? source.value));
      position();
      highlight(preferred);
    }
    function close() {
      if (menu.hidden) return;
      if (menu.hidePopover) menu.hidePopover();
      menu.hidden = true;
      control.setAttribute('aria-expanded', 'false');
      control.removeAttribute('aria-activedescendant');
      if (opened === handle) opened = null;
    }
    function open(showAll = false) {
      if (source.disabled) return;
      if (opened && opened !== handle) opened.close();
      opened = handle;
      filter = editable && !showAll && !allRows().some(row => row.value === source.value) ? source.value.trim().toLowerCase() : '';
      active = -1; rows = [];
      menu.hidden = false;
      if (menu.showPopover && !menu.matches(':popover-open')) menu.showPopover();
      control.setAttribute('aria-expanded', 'true');
      render();
    }
    function sync() {
      control.disabled = source.disabled;
      toggle.disabled = source.disabled;
      const caption = source.selectedOptions?.[0]?.label || 'Choose an option';
      if (!editable && control.textContent !== caption) control.textContent = caption;
      const next = JSON.stringify([allRows(), source.value]);
      if (next !== signature && !menu.hidden) render();
      signature = next;
      if (source.disabled) close();
    }
    function choose(index) {
      const row = rows[index];
      if (!row || row.disabled) return;
      const changed = source.value !== row.value;
      source.value = row.value;
      close(); sync(); control.focus();
      if (changed) {
        source.dispatchEvent(new Event('input', { bubbles: true }));
        source.dispatchEvent(new Event('change', { bubbles: true }));
        close(); // The editable input listener may open suggestions on input.
      }
    }
    const handle = { sync, close };
    controls.set(source, handle);
    toggle.addEventListener('click', e => { e.preventDefault(); if (menu.hidden) { control.focus(); open(true); } else close(); });
    if (editable) {
      toggle.addEventListener('pointerdown', e => e.preventDefault());
      source.addEventListener('click', () => open());
      source.addEventListener('input', () => open());
    }
    source.addEventListener('change', sync);
    control.addEventListener('blur', close);
    control.addEventListener('keydown', e => {
      const isOpen = !menu.hidden;
      if (e.key === 'Escape' && isOpen) { e.preventDefault(); e.stopPropagation(); close(); return; }
      if (e.key === 'Tab') { close(); return; }
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) && (!editable || isOpen || e.key.startsWith('Arrow'))) {
        e.preventDefault(); e.stopPropagation();
        if (!isOpen) open(true);
        const enabled = rows.map((row, i) => row.disabled ? -1 : i).filter(i => i >= 0);
        if (!enabled.length) return;
        const at = enabled.indexOf(active);
        const index = e.key === 'Home' ? 0 : e.key === 'End' ? enabled.length - 1 : e.key === 'ArrowDown' ? (at + 1) % enabled.length : (at <= 0 ? enabled.length : at) - 1;
        highlight(enabled[index]);
      } else if (e.key === 'Enter' || (!editable && e.key === ' ')) {
        if (isOpen && active >= 0) { e.preventDefault(); e.stopPropagation(); choose(active); }
        else if (!editable) { e.preventDefault(); e.stopPropagation(); open(true); }
        else close();
      } else if (!editable && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault(); e.stopPropagation();
        prefix = Date.now() - typedAt > 700 ? e.key : prefix + e.key; typedAt = Date.now();
        if (!isOpen) open(true);
        highlight(rows.findIndex(row => !row.disabled && row.label.toLowerCase().startsWith(prefix.toLowerCase())));
      }
    });
    document.addEventListener('pointerdown', e => { if (!wrapper.contains(e.target) && !menu.contains(e.target)) close(); });
    window.addEventListener('resize', close);
    document.addEventListener('scroll', e => { if (!menu.hidden && !menu.contains(e.target)) close(); }, true);
    new MutationObserver(sync).observe(options, { childList: true, subtree: true, characterData: true, attributes: true });
    if (editable) new MutationObserver(sync).observe(source, { attributes: true, attributeFilter: ['disabled'] });
    sync();
  }

  function setOptions(select, rows, selected = select.value) {
    // Preserve nodes while polling; replacing them dismisses open native menus.
    const unchanged = select.options.length === rows.length && rows.every((row, i) => select.options[i].value === row.value && select.options[i].label === row.label);
    if (!unchanged) select.replaceChildren(...rows.map(row => new Option(row.label, row.value)));
    if (rows.some(row => row.value === selected) && select.value !== selected) select.value = selected;
    controls.get(select)?.sync();
  }
  document.querySelectorAll('select, input[list]').forEach(enhance);
  return { sync: () => controls.forEach(control => control.sync()), setOptions };
})();
