// Quorum's browser UI. No framework, no bundler, no CDN.
//
// The three functions below are pure and exported so they can be tested in
// Node without a DOM; everything after the guard is wiring.

/**
 * Autocomplete candidates for the tag currently being typed.
 * Returns [] when the caret is not inside a tag.
 */
export function mentionsFor(text, names) {
  const at = text.lastIndexOf('@');
  if (at === -1) return [];
  const partial = text.slice(at + 1);
  if (/\s$/.test(partial)) return [];
  const lowered = partial.toLowerCase();
  return names.filter(name => name.toLowerCase().startsWith(lowered));
}

/** Select-all as a toggle: everything, unless everything is already selected. */
export function selectAll(allIds, selectedIds) {
  const complete = allIds.length > 0 && allIds.every(id => selectedIds.includes(id));
  return complete ? [] : [...allIds];
}

/** A stable colour per friendly name, so four voices stay distinguishable. */
export function authorColour(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) % 360;
  return `hsl(${hash} 62% 48%)`;
}

if (typeof document !== 'undefined') {
  const $ = selector => document.querySelector(selector);
  const api = async (path, options) => {
    const res = await fetch(`/api${path}`, options);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? 'request failed');
    return body;
  };
  const send = (path, method, payload) => api(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const state = { agents: [], rooms: [], roomId: null, selected: [], stream: null, turns: 0 };

  const show = view => {
    for (const section of document.querySelectorAll('main > section')) {
      section.hidden = section.dataset.view !== view;
    }
    for (const tab of document.querySelectorAll('nav button')) {
      tab.setAttribute('aria-current', String(tab.dataset.view === view));
    }
  };

  function notice(text) {
    const strip = $('#notices');
    const line = document.createElement('p');
    line.textContent = text;
    strip.append(line);
    strip.hidden = false;
  }

  function addMessage(message) {
    const list = $('#transcript');
    const item = document.createElement('article');
    item.className = 'message';
    const who = document.createElement('span');
    who.className = 'author';
    who.textContent = message.author;
    who.style.color = authorColour(message.author);
    const body = document.createElement('p');
    body.textContent = message.text;
    item.append(who, body);
    list.append(item);
    list.scrollTop = list.scrollHeight;
  }

  async function refreshAgents() {
    state.agents = await api('/agents');
    $('#agent-list').replaceChildren(...state.agents.map(agent => {
      const row = document.createElement('li');
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = authorColour(agent.name);
      const label = document.createElement('span');
      label.textContent = `${agent.name} — ${agent.engine} / ${agent.model}`;

      // Renaming is safe: messages carry the agent id, so past messages
      // re-render under the new name rather than being orphaned.
      const rename = document.createElement('button');
      rename.className = 'link';
      rename.textContent = 'Rename';
      rename.onclick = () => {
        const field = document.createElement('input');
        field.value = agent.name;
        const save = document.createElement('button');
        save.className = 'link';
        save.textContent = 'Save';
        save.onclick = async () => {
          try {
            await send(`/agents/${agent.id}`, 'PATCH', { name: field.value });
            await refreshAgents();
          } catch (error) {
            notice(error.message);
          }
        };
        row.replaceChildren(dot, field, save);
        field.focus();
      };

      row.append(dot, label, rename);
      return row;
    }));
    renderMemberPicker();
  }

  function renderMemberPicker() {
    $('#member-picker').replaceChildren(...state.agents.map(agent => {
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = state.selected.includes(agent.id);
      box.onchange = () => {
        state.selected = box.checked
          ? [...state.selected, agent.id]
          : state.selected.filter(id => id !== agent.id);
      };
      label.append(box, document.createTextNode(` ${agent.name}`));
      return label;
    }));
  }

  async function refreshRooms() {
    state.rooms = await api('/rooms');
    $('#room-list').replaceChildren(...state.rooms.map(room => {
      const button = document.createElement('button');
      button.textContent = room.name;
      button.onclick = () => openRoom(room.id);
      return button;
    }));
  }

  async function openRoom(roomId) {
    state.roomId = roomId;
    state.turns = 0;
    $('#turn-count').textContent = '0';
    $('#notices').replaceChildren();
    $('#notices').hidden = true;
    const messages = await api(`/rooms/${roomId}/messages`);
    $('#transcript').replaceChildren();
    messages.forEach(addMessage);
    state.stream?.close();
    state.stream = new EventSource(`/api/rooms/${roomId}/stream`);
    state.stream.addEventListener('message', event => addMessage(JSON.parse(event.data).message));
    state.stream.addEventListener('notice', event => notice(JSON.parse(event.data).text));
    state.stream.addEventListener('turn', () => {
      $('#turn-count').textContent = String(++state.turns);
    });
    show('room');
  }

  function wireComposer() {
    const input = $('#composer');
    const hints = $('#hints');
    input.addEventListener('input', () => {
      const names = state.agents.map(agent => agent.name);
      const matches = mentionsFor(input.value, names);
      hints.replaceChildren(...matches.slice(0, 6).map(name => {
        const chip = document.createElement('button');
        chip.textContent = `@${name}`;
        chip.onclick = () => {
          input.value = input.value.replace(/@[^@]*$/, `@${name} `);
          hints.replaceChildren();
          input.focus();
        };
        return chip;
      }));
    });
    $('#send').onclick = async () => {
      const text = input.value.trim();
      if (text === '' || state.roomId === null) return;
      input.value = '';
      hints.replaceChildren();
      try {
        await send(`/rooms/${state.roomId}/messages`, 'POST', { author: 'you', text });
      } catch (error) {
        notice(error.message);
      }
    };
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        $('#send').click();
      }
    });
  }

  function wireForms() {
    $('#import-agent').onsubmit = async event => {
      event.preventDefault();
      const form = new FormData(event.target);
      try {
        await send('/agents', 'POST', {
          engine: form.get('engine'),
          model: form.get('model'),
          name: form.get('name'),
          persona: form.get('persona'),
        });
        event.target.reset();
        await refreshAgents();
      } catch (error) {
        notice(error.message);
      }
    };

    $('#select-all').onclick = () => {
      state.selected = selectAll(state.agents.map(agent => agent.id), state.selected);
      renderMemberPicker();
    };

    $('#new-room').onsubmit = async event => {
      event.preventDefault();
      const form = new FormData(event.target);
      try {
        const room = await send('/rooms', 'POST', {
          name: form.get('name'),
          projectPath: form.get('projectPath'),
          memberIds: state.selected,
        });
        event.target.reset();
        state.selected = [];
        await refreshRooms();
        await openRoom(room.id);
      } catch (error) {
        notice(error.message);
      }
    };

    for (const tab of document.querySelectorAll('nav button')) {
      tab.onclick = () => show(tab.dataset.view);
    }
  }

  wireComposer();
  wireForms();
  refreshAgents().then(refreshRooms).then(() => show('rooms')).catch(error => notice(error.message));
}
