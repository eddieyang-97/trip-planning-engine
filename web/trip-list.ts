type TripChoice = {id: string; name: string; summary: string};
type Placement = 'before' | 'after';

export function configureTripList(list: HTMLElement, open: (id: string) => void,
  move: (id: string, anchor: string, placement: Placement) => void) {
  let cancelDrag: (() => void) | undefined;

  function render(trips: TripChoice[], current: string | undefined, reorderable: boolean, busy: boolean, focusId?: string) {
    cancelDrag?.();
    let focus: HTMLButtonElement | undefined;
    list.replaceChildren(...trips.map((trip, index) => {
      const entry = document.createElement('div');
      entry.className = 'trip-list-entry';
      entry.dataset.tripId = trip.id;

      const choice = document.createElement('button');
      choice.type = 'button';
      choice.className = 'trip-choice';
      choice.textContent = trip.name;
      choice.onclick = () => open(trip.id);
      if (current === trip.id) {
        choice.classList.add('active');
        choice.setAttribute('aria-current', 'page');
      }
      const summary = document.createElement('span');
      summary.textContent = trip.summary;
      choice.append(summary);
      entry.append(choice);
      if (focusId === trip.id) focus = choice;
      if (!reorderable || trips.length < 2) return entry;

      entry.classList.add('trip-list-reorderable');
      const grip = document.createElement('button');
      grip.type = 'button';
      grip.className = 'trip-grip';
      grip.textContent = '⠿';
      grip.title = 'Drag to reorder. Select for move buttons.';
      grip.setAttribute('aria-label', `Reorder ${trip.name}`);
      grip.setAttribute('aria-expanded', 'false');
      grip.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown ArrowLeft ArrowRight');
      grip.setAttribute('aria-controls', `trip-moves-${trip.id}`);
      grip.disabled = busy;
      if (focusId === trip.id) focus = grip;

      const actions = document.createElement('div');
      actions.id = `trip-moves-${trip.id}`;
      actions.className = 'trip-move-actions';
      actions.hidden = true;
      let dragged = false;
      grip.onclick = event => {
        if (event.detail && dragged) return;
        actions.hidden = !actions.hidden;
        grip.setAttribute('aria-expanded', String(!actions.hidden));
      };
      for (const [label, step, placement] of [['Earlier', -1, 'before'], ['Later', 1, 'after']] as const) {
        const neighbor = trips[index + step];
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'subtle';
        action.textContent = label;
        action.setAttribute('aria-label', `Move ${trip.name} ${label.toLowerCase()}`);
        action.disabled = busy || !neighbor;
        action.onclick = () => { if (neighbor) move(trip.id, neighbor.id, placement); };
        actions.append(action);
      }
      grip.onkeydown = event => {
        const step = ['ArrowUp', 'ArrowLeft'].includes(event.key) ? -1 : ['ArrowDown', 'ArrowRight'].includes(event.key) ? 1 : 0;
        if (!step) return;
        event.preventDefault();
        const neighbor = trips[index + step];
        if (neighbor) move(trip.id, neighbor.id, step < 0 ? 'before' : 'after');
      };
      grip.onpointerdown = event => {
        if (!event.isPrimary || event.button !== 0 || busy) return;
        cancelDrag?.();
        dragged = false;
        const {pointerId, clientX: startX, clientY: startY} = event;
        let x = startX, y = startY, frame = 0;
        let target: HTMLElement | undefined;
        let placement: Placement = 'before';
        const clearTarget = () => target?.removeAttribute('data-drop');
        const updateTarget = () => {
          clearTarget();
          const candidate = document.elementFromPoint(x, y)?.closest<HTMLElement>('.trip-list-entry');
          target = candidate && candidate !== entry && list.contains(candidate) ? candidate : undefined;
          if (!target) return;
          const bounds = target.getBoundingClientRect();
          placement = y > bounds.top + bounds.height / 2 ? 'after' : 'before';
          target.dataset.drop = placement;
        };
        const autoScroll = () => {
          if (list.scrollHeight > list.clientHeight) {
            const {left, right, top, bottom} = list.getBoundingClientRect();
            if (x >= left && x <= right) list.scrollTop += y < top + 28 ? -12 : y > bottom - 28 ? 12 : 0;
          } else {
            window.scrollBy(0, y < 36 ? -12 : y > window.innerHeight - 36 ? 12 : 0);
          }
          updateTarget();
          frame = requestAnimationFrame(autoScroll);
        };
        const finish = () => {
          cancelAnimationFrame(frame);
          clearTarget();
          entry.classList.remove('trip-list-dragging');
          grip.onpointermove = grip.onpointerup = grip.onpointercancel = grip.onlostpointercapture = null;
          if (grip.hasPointerCapture(pointerId)) grip.releasePointerCapture(pointerId);
          cancelDrag = undefined;
        };
        cancelDrag = finish;
        grip.setPointerCapture(pointerId);
        grip.onpointermove = next => {
          if (next.pointerId !== pointerId) return;
          x = next.clientX;
          y = next.clientY;
          if (!dragged && Math.hypot(x - startX, y - startY) > 6) {
            dragged = true;
            entry.classList.add('trip-list-dragging');
            frame = requestAnimationFrame(autoScroll);
          }
          if (dragged) updateTarget();
        };
        grip.onpointerup = end => {
          if (end.pointerId !== pointerId) return;
          if (dragged) { x = end.clientX; y = end.clientY; updateTarget(); }
          const anchor = target?.dataset.tripId;
          finish();
          if (dragged && anchor) move(trip.id, anchor, placement);
        };
        grip.onpointercancel = grip.onlostpointercapture = event => { if (event.pointerId === pointerId) finish(); };
      };
      entry.append(grip, actions);
      return entry;
    }));
    focus?.focus();
  }
  return {render};
}
