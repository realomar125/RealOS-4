// RealOS notifications: pop-up banners, plus the panel you pull down from the status bar clock.
//
// To send one from anywhere:
//   Notifications.push({ title: 'Music', message: 'Lyrics added', icon: 'fa-music', color: '#fa2d48' });

const Notifications = (() => {
    const BANNER_MS = 3000;      // how long a pop-up stays on screen
    const SLIDE_MS = 500;        // slide in / out time (matches notifications.css)
    const PULL_DISTANCE = 300;   // same pull distance as the control center
    const OPEN_PULL = 90;        // pull this far to open
    const CLOSE_PULL = 60;       // swipe up this far to close
    const DISMISS_PULL = 110;    // swipe a card this far sideways to dismiss it
    const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

    // Control center row delays (opening / closing), reused row by row
    const DELAY_IN = [0.01, 0.03, 0.07, 0.11, 0.15, 0.19];
    const DELAY_OUT = [0.055, 0.055, 0.045, 0.03, 0.015, 0];

    // Pop-ups shown after the home screen first appears. "after" = seconds.
    const STARTUP = [
        { after: 3, title: 'Welcome to RealOS 4!', message: 'made by @rrealomarr', icon: 'fa-bell', color: '#007aff' }
    ];

    // Runs when a notification is tapped. Actions go here later.
    const onTap = (item) => { };

    const items = [];
    let queue = [];
    let nextId = 1;
    let isOpen = false;
    let banner = null;           // notification currently popping up
    let bannerTimer = null;
    let hideTimer = null;
    let drag = null;
    let swallowClick = false;
    let started = false;
    let throwing = false;        // a swiped pop-up is still leaving

    const $ = (id) => document.getElementById(id);
    const clamp = (v) => Math.max(0, Math.min(1, v));

    // Pop-ups and the panel only work once you are past the lock screen
    const isAvailable = () => State.poweredOn && !State.locked
        && !$('global-loading-screen')
        && !$('setup-screen').classList.contains('active');

    const canOpen = () => isAvailable() && !ControlCenter.isOpen;

    const age = (time) => {
        const mins = Math.floor((Date.now() - time) / 60000);
        if (mins < 1) return 'now';
        return mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h`;
    };

    const el = (tag, className, text) => {
        const node = document.createElement(tag);
        node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    };

    // Icon + text, shared by pop-ups and panel cards
    const content = (item) => {
        const icon = el('div', 'nc-icon');
        icon.style.background = item.color;
        icon.appendChild(el('i', `fas ${item.icon}`));

        const head = el('div', 'nc-head');
        head.append(el('span', 'nc-title', item.title), el('span', 'nc-time', age(item.time)));
        const body = el('div', 'nc-body');
        body.append(head, el('div', 'nc-msg', item.message));
        return [icon, body];
    };

    /* ---------- Panel list ---------- */

    const buildItem = (item) => {
        const slot = el('div', 'nc-item nc-fly');   // flies in and out, slides down
        const card = el('div', 'nc-card');          // swipes and fades
        slot.dataset.id = item.id;
        card.append(...content(item));
        card.addEventListener('click', () => onTap(item));
        slot.appendChild(card);
        return slot;
    };

    const setDelays = () => {
        const set = (node, row) => {
            const i = Math.min(row, DELAY_IN.length - 1);
            node.style.setProperty('--in', `${DELAY_IN[i]}s`);
            node.style.setProperty('--out', `${DELAY_OUT[i]}s`);
        };
        set($('nc-header'), 0);
        set($('nc-empty'), 1);
        [...$('nc-list').children].forEach((slot, i) => set(slot, i + 1));
    };

    // Cross-fades between the list and "No new notifications"
    const updateEmpty = () => $('nc-panel').classList.toggle('is-empty', items.length === 0);

    const render = () => {
        $('nc-list').replaceChildren(...items.map(buildItem));
        updateEmpty();
        setDelays();
    };

    // New arrival while the panel is showing: older cards slide down, the new one fades in
    const insert = (item) => {
        const list = $('nc-list');
        const older = [...list.children].map((node) => [node, node.offsetTop - list.scrollTop]);
        const slot = buildItem(item);
        list.prepend(slot);
        updateEmpty();
        setDelays();
        older.forEach(([node, top]) => {
            const moved = top - (node.offsetTop - list.scrollTop);
            if (moved) node.animate([{ transform: `translateY(${moved}px)` }, { transform: 'none' }], { duration: 450, easing: EASE });
        });
        slot.firstChild.animate(
            [{ opacity: 0, transform: 'scale(0.94)' }, { opacity: 1, transform: 'none' }],
            { duration: 450, delay: older.length ? 130 : 0, easing: 'ease-out', fill: 'backwards' }
        );
    };

    const forget = (id) => {
        const i = items.findIndex((n) => n.id === id);
        if (i < 0) return false;
        items.splice(i, 1);
        queue = queue.filter((n) => n.id !== id);
        return true;
    };

    const flyOut = (card, direction, delay = 0) => card.animate(
        [
            { transform: card.style.transform || 'none', opacity: card.style.opacity || 1 },
            { transform: `translateX(${direction * 110}%)`, opacity: 0 }
        ],
        { duration: 260, delay, easing: 'cubic-bezier(0.4, 0, 0.7, 1)', fill: 'forwards' }
    ).finished;

    // Swiped away: the card leaves, then the gap closes smoothly
    const dismiss = (slot, direction) => {
        if (slot.classList.contains('leaving') || !forget(Number(slot.dataset.id))) return;
        slot.classList.add('leaving');
        updateEmpty();
        flyOut(slot.firstChild, direction).then(() => {
            slot.style.overflow = 'hidden';
            return slot.animate(
                [{ height: `${slot.offsetHeight}px`, marginBottom: '8px' }, { height: '0px', marginBottom: '0px' }],
                { duration: 280, easing: EASE, fill: 'forwards' }
            ).finished;
        }).then(() => {
            slot.remove();
            setDelays();
        });
    };

    /* ---------- Pop-ups ---------- */

    const showNext = () => {
        if (banner || !queue.length || isOpen || drag || !isAvailable()) return;
        banner = queue.shift();
        const box = $('nc-banner');
        box.replaceChildren(...content(banner));
        void box.offsetHeight;
        box.classList.add('show');
        bannerTimer = setTimeout(hideBanner, SLIDE_MS + BANNER_MS);
    };

    // Drop any position left over from a swipe
    const resetBanner = () => {
        const box = $('nc-banner');
        box.style.transition = box.style.transform = box.style.opacity = box.style.pointerEvents = '';
    };

    const hideBanner = () => {
        if (throwing) return;    // a swiped pop-up finishes leaving on its own
        clearTimeout(bannerTimer);
        if (drag && drag.isBanner) drag = null;
        if (!banner) return;
        resetBanner();
        $('nc-banner').classList.remove('show');
        bannerTimer = setTimeout(() => { banner = null; showNext(); }, SLIDE_MS);
    };

    // Swiped off the screen: it is dismissed, so it leaves the panel too
    const dismissBanner = (direction) => {
        const box = $('nc-banner');
        forget(banner.id);
        const slot = $('nc-list').querySelector(`[data-id="${banner.id}"]`);
        if (slot) slot.remove();
        updateEmpty();

        throwing = true;
        clearTimeout(bannerTimer);
        box.style.pointerEvents = 'none';
        const leaving = box.animate(
            [
                { transform: box.style.transform, opacity: box.style.opacity || 1 },
                { transform: `translateX(${direction * 110}%)`, opacity: 0 }
            ],
            { duration: 260, easing: 'ease-in', fill: 'forwards' }
        );
        bannerTimer = setTimeout(() => {
            box.style.transition = 'none';
            box.classList.remove('show');
            void box.offsetHeight;
            leaving.cancel();
            resetBanner();
            throwing = false;
            banner = null;
            showNext();
        }, 260);
    };

    const push = ({ title, message = '', icon = 'fa-bell', color = '#007aff' }) => {
        const item = { id: nextId++, title, message, icon, color, time: Date.now() };
        items.unshift(item);
        if (document.body.classList.contains('nc-active')) insert(item);
        if (!isOpen) {
            queue.push(item);
            showNext();
        }
        return item.id;
    };

    // Clear all: cards leave one after another while the empty text fades in
    const clear = () => {
        items.length = 0;
        queue = [];
        updateEmpty();
        const leaving = [...$('nc-list').children].filter((slot) => !slot.classList.contains('leaving'));
        leaving.forEach((slot) => slot.classList.add('leaving'));
        Promise.all(leaving.map((slot, i) => flyOut(slot.firstChild, 1, Math.min(i, 8) * 60)))
            .then(() => leaving.forEach((slot) => slot.remove()));
    };

    /* ---------- Panel ---------- */

    const setProgress = (p) => $('screen').style.setProperty('--nc-p', p);

    const activate = () => {
        clearTimeout(hideTimer);
        if (document.body.classList.contains('nc-active')) return;
        $('nc-date').textContent = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
        render();
        $('nc-list').scrollTop = 0;
        document.body.classList.add('nc-active');
        void $('screen').offsetHeight;
    };

    // Plays the fly-in (or fly-out) of everything in the panel
    const showElements = (show) => $('nc-panel').classList.toggle('nc-show', show);

    // Animate to fully open or fully closed
    const settle = (open) => {
        clearTimeout(hideTimer);
        document.body.classList.remove('nc-dragging');
        document.body.classList.toggle('nc-open', open);
        isOpen = open;
        setProgress(open ? 1 : 0);
        showElements(open);
        if (open) {
            queue = [];          // you can see them all now, no need to pop them up
            hideBanner();
        } else {
            hideTimer = setTimeout(() => document.body.classList.remove('nc-active'), SLIDE_MS);
        }
    };

    const open = () => {
        if (!canOpen()) return;
        activate();
        settle(true);
    };

    const close = () => {
        if (document.body.classList.contains('nc-active')) settle(false);
    };

    // Instant close, used when the phone locks or powers off
    const forceClose = () => {
        clearTimeout(hideTimer);
        drag = null;
        isOpen = false;
        hideBanner();
        showElements(false);
        document.body.classList.remove('nc-active', 'nc-open', 'nc-dragging');
        setProgress(0);
    };

    /* ---------- Gestures ---------- */

    const startDrag = (e) => {
        if (e.button !== 0 || drag) return;
        if (!isOpen && !canOpen()) return;
        const list = $('nc-list');
        drag = {
            id: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            last: 0,
            lastT: e.timeStamp,
            velocity: 0,
            wasOpen: isOpen,
            mode: null,
            card: e.target.closest('.nc-item:not(.leaving) > .nc-card'),
            onList: list.contains(e.target),
            scrollTop: list.scrollTop
        };
    };

    // Touching a pop-up holds it on screen until you let go
    const startBannerDrag = (e) => {
        const box = $('nc-banner');
        if (e.button !== 0 || drag || throwing || !box.classList.contains('show')) return;
        clearTimeout(bannerTimer);
        drag = {
            id: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            last: e.clientX,
            lastT: e.timeStamp,
            velocity: 0,
            mode: null,
            card: box,
            isBanner: true
        };
    };

    // Was this a far enough (or fast enough) sideways swipe to dismiss?
    const swipedAway = (d, e) => {
        const dx = (d.last - d.x) / cardScale(d.card);
        const flick = e.timeStamp - d.lastT < 80 ? d.velocity : 0;
        const flicked = Math.abs(flick) > 0.5 && Math.abs(dx) > 30 && Math.sign(flick) === Math.sign(dx);
        return e.type !== 'pointercancel' && (Math.abs(dx) > DISMISS_PULL || flicked) ? Math.sign(dx) : 0;
    };

    // Works out what the finger is doing once it has moved a little
    const pickMode = (dx, dy) => {
        if (drag.isBanner) return Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) ? 'swipe' : null;
        if (drag.wasOpen && drag.card && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) return 'swipe';
        if (Math.abs(dy) < 8 || (!drag.wasOpen && dy < 0)) return null;
        // A long list scrolls first; at the end of the list the swipe closes the panel
        const list = $('nc-list');
        const room = list.scrollHeight - list.clientHeight - drag.scrollTop;
        const scrolls = drag.wasOpen && drag.onList && (dy < 0 ? room > 1 : drag.scrollTop > 0);
        return scrolls ? 'scroll' : 'panel';
    };

    // Screen pixels per CSS pixel (the phone is scaled to fit the window)
    const cardScale = (card) => card.getBoundingClientRect().width / card.offsetWidth || 1;

    const moveDrag = (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        if (e.pointerType === 'mouse' && e.buttons === 0) { endDrag(e); return; }
        const dx = e.clientX - drag.x;
        const dy = e.clientY - drag.y;

        if (!drag.mode) {
            drag.mode = pickMode(dx, dy);
            if (!drag.mode) return;
            drag.last = drag.mode === 'swipe' ? drag.x : drag.y;
            if (drag.isBanner) drag.card.style.transition = 'none';
            if (drag.mode === 'panel') {
                activate();
                document.body.classList.add('nc-dragging');
                hideBanner();
            }
        }

        const pos = drag.mode === 'swipe' ? e.clientX : e.clientY;
        const dt = e.timeStamp - drag.lastT;
        if (dt > 0) drag.velocity = (pos - drag.last) / dt;
        drag.last = pos;
        drag.lastT = e.timeStamp;

        if (drag.mode === 'swipe') {
            const x = dx / cardScale(drag.card);
            drag.card.style.transform = `translateX(${x}px)`;
            drag.card.style.opacity = Math.max(0.25, 1 - Math.abs(x) / 320);
        } else if (drag.mode === 'scroll') {
            $('nc-list').scrollTop = drag.scrollTop - dy;
        } else {
            setProgress(clamp((drag.wasOpen ? 1 : 0) + dy / PULL_DISTANCE));
            // Like the control center: elements pop in once the pull is far enough to count
            showElements(drag.wasOpen ? dy > -CLOSE_PULL : dy > OPEN_PULL);
        }
    };

    const springBack = (card) => {
        card.animate(
            [{ transform: card.style.transform, opacity: card.style.opacity }, { transform: 'none', opacity: 1 }],
            { duration: 300, easing: EASE }
        );
        card.style.transform = '';
        card.style.opacity = '';
    };

    const endDrag = (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const d = drag;
        drag = null;

        // Stop the end of a swipe from counting as a tap
        if (d.mode) {
            swallowClick = true;
            setTimeout(() => { swallowClick = false; }, 0);
        }

        if (d.isBanner) {
            const direction = d.mode ? swipedAway(d, e) : 0;
            if (direction) {
                dismissBanner(direction);
                return;
            }
            if (d.mode) {
                springBack(d.card);
                d.card.style.transition = '';
            }
            bannerTimer = setTimeout(hideBanner, BANNER_MS);
            return;
        }

        if (d.mode === 'swipe') {
            const direction = swipedAway(d, e);
            if (direction) dismiss(d.card.parentElement, direction);
            else springBack(d.card);
        } else if (d.mode === 'panel') {
            const flick = e.timeStamp - d.lastT < 80 ? d.velocity : 0;
            const dy = d.last - d.y;
            settle(d.wasOpen
                ? !(dy < -CLOSE_PULL || flick < -0.4)
                : flick > 0.4 || (dy > OPEN_PULL && flick > -0.4));
        }
    };

    /* ---------- Setup ---------- */

    const tick = () => {
        if (!isAvailable()) {
            if (banner && $('nc-banner').classList.contains('show')) hideBanner();
            return;
        }
        if (!started) {
            started = true;
            STARTUP.forEach((n) => setTimeout(() => push(n), n.after * 1000));
        }
        showNext();
    };

    const init = () => {
        const clock = $('clock');
        const panel = $('nc-panel');

        clock.addEventListener('pointerdown', startDrag);
        panel.addEventListener('pointerdown', (e) => { if (isOpen) startDrag(e); });
        window.addEventListener('pointermove', moveDrag);
        window.addEventListener('pointerup', endDrag);
        window.addEventListener('pointercancel', endDrag);

        // Mouse wheel down on the clock opens the panel, like the control center
        clock.addEventListener('wheel', (e) => {
            if (e.deltaY > 0 && !isOpen) {
                e.preventDefault();
                open();
            }
        }, { passive: false });

        // Cards fade out under the header once a long list is scrolled
        $('nc-list').addEventListener('scroll', (e) => {
            e.target.classList.toggle('is-scrolled', e.target.scrollTop > 0);
        });

        panel.addEventListener('click', (e) => {
            if (swallowClick) {
                e.stopPropagation();
                e.preventDefault();
            }
        }, true);
        $('nc-clear').addEventListener('click', clear);
        $('nc-banner').addEventListener('pointerdown', startBannerDrag);
        $('nc-banner').addEventListener('click', () => { if (banner && !swallowClick) onTap(banner); });

        // Space / Esc close the panel first, before the OS handles the key
        window.addEventListener('keydown', (e) => {
            if (isOpen && (e.code === 'Space' || e.key === 'Escape')) {
                e.preventDefault();
                e.stopImmediatePropagation();
                close();
            }
        }, true);

        // In nav button mode, pressing a button also closes the panel
        document.querySelector('.nav-buttons').addEventListener('click', close);

        render();
        setInterval(tick, 500);
    };

    init();

    return {
        push, clear, open, close, forceClose,
        get isOpen() { return isOpen; }
    };
})();
