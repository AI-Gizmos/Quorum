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

/** The words a human reads for an artifact state. */
const STATE_LABELS = {
  draft: 'draft',
  proposed: 'proposed',
  under_review: 'under review',
  voted: 'voted',
  approved: 'approved',
  merged: 'merged',
  rejected: 'rejected',
  rework: 'in rework',
  escalated: 'waiting on you',
};

/**
 * A state's label. An unknown state passes through rather than rendering an
 * empty chip, so a state added later is visible instead of invisible.
 */
export function stateBadge(state) {
  return STATE_LABELS[state] ?? String(state ?? '');
}

/**
 * The tally, and the override beside it rather than inside it.
 *
 * The spec requires an override to be visible: "2 reject — overridden by
 * you: approve" says what happened, where a single total would hide it.
 */
export function voteSummary(decision) {
  const entries = Object.entries(decision.memberTally ?? {});
  const counts = entries.length === 0
    ? 'no votes'
    : entries.map(([choice, n]) => `${n} ${choice}`).join(', ');
  const human = decision.poll?.humanChoice;
  return human ? `${counts} — overridden by you: ${human}` : counts;
}

/** A one-line quote of the message a reply answers, or nothing. */
export function threadLabel(message, byId) {
  const parent = message?.replyTo == null ? null : byId[message.replyTo];
  if (!parent) return '';
  const quoted = parent.text.length > 48 ? `${parent.text.slice(0, 48)}…` : parent.text;
  return `↳ @${parent.author}: ${quoted}`;
}

/**
 * Can a review start from this state?
 *
 * `escalated` is included on purpose: it is where everything that needs the
 * human ends up, and once they have dealt with the cause — committed their
 * own work, fixed the git error — looking again is the obvious next move.
 */
export function isReviewable(state) {
  return state === 'proposed' || state === 'escalated';
}

/**
 * What the override prompt came back with.
 *
 * Cancelling has to cancel: an override merges a branch into the viewer's
 * repository, and `prompt()` returns null on Escape, which an empty-string
 * fallback would turn into "yes, with no reason given".
 */
export function overrideFrom(promptResult) {
  if (promptResult === null || promptResult === undefined) {
    return { proceed: false, reason: '' };
  }
  return { proceed: true, reason: String(promptResult).trim() };
}

/** The models to offer for the chosen engine, and nothing from the other. */
export function modelsFor(engines, engine) {
  return engines?.[engine]?.models ?? [];
}

/**
 * Whether saving this model will make the server ask the CLI about it.
 *
 * The server waves through a model it suggested itself and probes the rest,
 * which takes seconds. Knowing which is which is what lets the page say
 * "checking" only when there is something to wait for.
 */
export function needsProbe(engines, engine, model) {
  const wanted = String(model ?? '').trim().toLowerCase();
  if (wanted === '') return false;
  return !modelsFor(engines, engine).some(known => known.toLowerCase() === wanted);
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
    ...(payload === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }),
  });

  const state = {
    agents: [], rooms: [], roomId: null, selected: [], stream: null, turns: 0,
    members: [], artifacts: [], byId: {}, engines: {},
  };

  const show = view => {
    clearNotices();
    // `form.reset()` restores the engine dropdown without firing `change`,
    // so the model hint can be left describing the engine you just used
    // rather than the one now selected. Re-sync whenever the screen opens.
    if (view === 'agents') renderModelOptions();
    for (const section of document.querySelectorAll('main > section')) {
      section.hidden = section.dataset.view !== view;
    }
    for (const tab of document.querySelectorAll('nav button')) {
      tab.setAttribute('aria-current', String(tab.dataset.view === view));
    }
  };

  function clearNotices() {
    const strip = $('#notices');
    strip.replaceChildren();
    strip.hidden = true;
  }

  /**
   * Run `work` with the button out of action and saying what is happening.
   *
   * A model the server has to ask the CLI about takes seconds; without this
   * the page looks like it ignored the click, which is exactly the
   * complaint that started all of this.
   */
  async function whileBusy(button, label, work) {
    const was = button.textContent;
    button.disabled = true;
    button.textContent = label;
    try {
      return await work();
    } finally {
      button.disabled = false;
      button.textContent = was;
    }
  }

  function notice(text) {
    const strip = $('#notices');
    const line = document.createElement('p');
    line.textContent = text;
    strip.append(line);
    strip.hidden = false;
  }

  function addMessage(message) {
    state.byId[message.id] = message;
    const list = $('#transcript');
    const item = document.createElement('article');
    item.className = 'message';
    const who = document.createElement('span');
    who.className = 'author';
    who.textContent = message.author;
    who.style.color = authorColour(message.author);

    // Threading: a reply shows what it answers. The server validates the id
    // against this room, so an unresolvable one simply renders nothing.
    const thread = threadLabel(message, state.byId);
    if (thread !== '') {
      const quote = document.createElement('p');
      quote.className = 'thread';
      quote.textContent = thread;
      item.append(quote);
    }

    const body = document.createElement('p');
    body.textContent = message.text;
    item.append(who, body);
    list.append(item);
    list.scrollTop = list.scrollHeight;
  }

  /** The artifact strip: what the room is deciding about, and its state. */
  async function refreshArtifacts() {
    state.artifacts = await api(`/rooms/${state.roomId}/artifacts`);
    $('#artifacts').replaceChildren(...state.artifacts.map(artifact => {
      const row = document.createElement('li');
      const badge = document.createElement('span');
      badge.className = `badge state-${artifact.state}`;
      badge.textContent = stateBadge(artifact.state);
      const title = document.createElement('span');
      title.textContent = artifact.title;

      row.append(badge, title);
      if (isReviewable(artifact.state)) {
        const review = document.createElement('button');
        review.className = 'link';
        review.textContent = 'Review';
        review.onclick = async () => {
          review.disabled = true;
          review.textContent = 'Reviewing…';
          try {
            await send(`/artifacts/${artifact.id}/review`, 'POST', {});
          } catch (error) {
            notice(error.message);
          }
          await refreshArtifacts();
          await refreshDecisions();
        };
        row.append(review);
      }
      return row;
    }));
  }

  /** The decision record, with every vote, its reasoning and its model. */
  async function refreshDecisions(query = '') {
    const path = `/rooms/${state.roomId}/decisions${query ? `?q=${encodeURIComponent(query)}` : ''}`;
    const decisions = await api(path);
    $('#decisions').replaceChildren(...decisions.map(decision => {
      const item = document.createElement('li');
      const head = document.createElement('p');
      head.className = 'decision-head';
      head.textContent = `${decision.poll.question} — ${voteSummary(decision)}`;
      const outcome = document.createElement('p');
      outcome.className = 'decision-outcome';
      outcome.textContent = decision.poll.outcome ?? '';
      const votes = document.createElement('ul');
      votes.className = 'votes';
      for (const vote of decision.votes) {
        const line = document.createElement('li');
        const who = document.createElement('span');
        who.className = 'author';
        who.style.color = authorColour(vote.voter);
        who.textContent = `@${vote.voter}`;
        const rest = document.createElement('span');
        rest.textContent = ` (${vote.model}) ${vote.choice}: ${vote.reasoning}`;
        line.append(who, rest);
        votes.append(line);
      }
      item.append(head, outcome, votes);

      // The override. Offered while the change can still move; a merged one
      // cannot be reversed from here, and the server refuses it too.
      if (decision.artifact && decision.artifact.state !== 'merged') {
        const actions = document.createElement('p');
        for (const choice of ['approve', 'reject']) {
          const button = document.createElement('button');
          button.className = 'link';
          button.textContent = `Override: ${choice}`;
          button.onclick = async () => {
            const { proceed, reason } = overrideFrom(
              window.prompt(`Why are you overriding with "${choice}"?`),
            );
            if (!proceed) return;
            try {
              await send(`/polls/${decision.poll.id}/decision`, 'POST', { choice, reason });
            } catch (error) {
              notice(error.message);
            }
            await refreshArtifacts();
            await refreshDecisions();
          };
          actions.append(button);
        }
        item.append(actions);
      }
      return item;
    }));
  }

  async function refreshAgents() {
    state.agents = await api('/agents');
    if (Object.keys(state.engines).length === 0) state.engines = await api('/engines');
    renderModelOptions();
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

      // Repinning in place rather than remove-and-reimport: a member whose
      // model its CLI refuses is otherwise unusable forever, and removing it
      // to fix that would archive everything it has said.
      const repin = document.createElement('button');
      repin.className = 'link';
      repin.textContent = 'Model';
      repin.onclick = () => {
        const field = document.createElement('input');
        field.value = agent.model;
        field.setAttribute('list', `models-${agent.id}`);
        const list = document.createElement('datalist');
        list.id = `models-${agent.id}`;
        list.replaceChildren(...modelsFor(state.engines, agent.engine).map(model => {
          const option = document.createElement('option');
          option.value = model;
          return option;
        }));
        const save = document.createElement('button');
        save.className = 'link';
        save.textContent = 'Save';
        save.onclick = async () => {
          const wanted = field.value.trim();
          try {
            await whileBusy(
              save,
              needsProbe(state.engines, agent.engine, wanted) ? 'Checking…' : 'Saving…',
              () => send(`/agents/${agent.id}`, 'PATCH', { model: wanted }),
            );
            await refreshAgents();
            await refreshRooms();
          } catch (error) {
            notice(error.message);
          }
        };
        row.replaceChildren(dot, field, list, save);
        field.focus();
      };

      const remove = document.createElement('button');
      remove.className = 'link danger';
      remove.textContent = 'Remove';
      remove.onclick = async () => {
        if (!window.confirm(`Remove ${agent.name} from the registry?`)) return;
        try {
          const result = await send(`/agents/${agent.id}`, 'DELETE');
          if (result.removed === 'archived') {
            notice(`${agent.name} is out of the registry. Its past messages and votes `
              + 'stay in the record.');
          }
          await refreshAgents();
          await refreshRooms();
        } catch (error) {
          notice(error.message);
        }
      };

      row.append(dot, label, rename, repin, remove);
      return row;
    }));
    renderMemberPicker();
  }

  /** Offer the chosen engine's models, and say where the list came from. */
  function renderModelOptions() {
    const engine = document.querySelector('#import-agent [name=engine]')?.value ?? 'claude';
    const info = state.engines[engine] ?? { models: [], default: '', note: '' };
    $('#model-options').replaceChildren(...modelsFor(state.engines, engine).map(model => {
      const option = document.createElement('option');
      option.value = model;
      return option;
    }));
    const field = $('#model');
    field.placeholder = info.default || 'the model id your account can reach';
    // Only clear a value that belongs to the other engine, never one typed.
    const other = Object.entries(state.engines)
      .filter(([name]) => name !== engine)
      .flatMap(([, value]) => value.models);
    if (other.includes(field.value)) field.value = '';
    $('#model-note').textContent = info.note ?? '';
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
    state.byId = {};
    state.members = await api(`/rooms/${roomId}/members`);
    const messages = await api(`/rooms/${roomId}/messages`);
    $('#transcript').replaceChildren();
    messages.forEach(addMessage);
    await refreshArtifacts();
    await refreshDecisions();
    state.stream?.close();
    state.stream = new EventSource(`/api/rooms/${roomId}/stream`);
    state.stream.addEventListener('message', event => addMessage(JSON.parse(event.data).message));
    state.stream.addEventListener('notice', event => notice(JSON.parse(event.data).text));
    state.stream.addEventListener('turn', () => {
      $('#turn-count').textContent = String(++state.turns);
    });
    state.stream.addEventListener('artifact', () => { void refreshArtifacts(); });
    state.stream.addEventListener('poll', () => {
      // Keep whatever the human has typed in the search box.
      void refreshDecisions(($('#decision-search')?.value ?? '').trim());
    });
    show('room');
  }

  function wireComposer() {
    const input = $('#composer');
    const hints = $('#hints');
    input.addEventListener('input', () => {
      // The room's members, not the whole registry: offering a name that is
      // not in this room suggests a tag that can never be answered.
      const names = state.members.map(member => member.name);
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
      clearNotices();
      const form = new FormData(event.target);
      const engine = form.get('engine');
      const model = String(form.get('model') ?? '').trim();
      const button = event.target.querySelector('button[type=submit]');
      try {
        await whileBusy(
          button,
          needsProbe(state.engines, engine, model) ? `Checking ${model}…` : 'Importing…',
          () => send('/agents', 'POST', {
            engine,
            model,
            name: form.get('name'),
            persona: form.get('persona'),
          }),
        );
        event.target.reset();
        await refreshAgents();
      } catch (error) {
        notice(error.message);
      }
    };

    document.querySelector('#import-agent [name=engine]')
      .addEventListener('change', renderModelOptions);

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

    $('#propose').onsubmit = async event => {
      event.preventDefault();
      const form = new FormData(event.target);
      const ref = String(form.get('ref') ?? '').trim();
      if (ref === '' || state.roomId === null) return;
      try {
        await send(`/rooms/${state.roomId}/artifacts`, 'POST', {
          ref,
          title: String(form.get('title') ?? '').trim() || ref,
        });
        event.target.reset();
        await refreshArtifacts();
      } catch (error) {
        notice(error.message);
      }
    };

    $('#decision-search').addEventListener('input', event => {
      if (state.roomId !== null) void refreshDecisions(event.target.value.trim());
    });

    for (const tab of document.querySelectorAll('nav button')) {
      tab.onclick = () => show(tab.dataset.view);
    }
  }

  wireComposer();
  wireForms();
  refreshAgents().then(refreshRooms).then(() => show('rooms')).catch(error => notice(error.message));
}
