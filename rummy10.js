(function () {
    let scene;
    let currentScript = document.currentScript;

    const MAX_PLAYERS = 10;
    const MAX_HAND_CARDS = 11; // Max is 11 (start with 10, draw 1)
    const TURN_DURATION = 180 * 1000;
    const DISCONNECT_TIMEOUT_MS = 45000;

    // After each hand the result shows for this long before the next is dealt (the host can skip it).
    const HAND_PAUSE_MS = 20000;

    // The wins and losses kept in the space state: at most this many people.
    const BOARD_SIZE = 20;

    // --- Host ---
    // One person, the host, runs the timers, kicks and automatic steps. When the host leaves the
    // space (or none is set), the next host is the connected player in the game with the lowest uid,
    // or the lowest uid in the space when nobody is playing. Everyone works this out the same way, so
    // only that person takes over and saves it. The host has to be gone for HOST_GRACE_MS first, and
    // nobody takes over in their first HOST_GRACE_MS after loading, while the user list fills in.
    const HOST_GRACE_MS = 5000;
    // A host who isn't seated in the game while others are playing hands over to the seated player with
    // the lowest uid after HOST_AWAY_MS (unless the host is the space owner or an admin). Players who go
    // AFK at the table are removed by the game's own timers, so an AFK host ends up here too.
    const HOST_AWAY_MS = 3 * 60 * 1000;
    // After any host change, only the space owner and admins can use CLAIM HOST for this long.
    const HOST_CLAIM_COOLDOWN_MS = 2 * 60 * 1000;
    // Space owner or admin (moderators). Other players' admin status may not reach this client, so a host who
    // is one says so in the saved state (hostStaff, written by the host itself) for everyone to go by.
    const isStaff = (uid, state) => {
        if (!uid) return false;
        const owner = scene.space && scene.space.owner && String(scene.space.owner.uid);
        const u = (scene.localUser && String(scene.localUser.uid) === String(uid)) ? scene.localUser : (scene.users || {})[uid];
        if (String(uid) === owner || !!(u && u.isSpaceAdmin)) return true;
        return !!(state && state.hostStaff && String(state.hostStaff) === String(uid) && String(state.currentHostUid) === String(uid));
    };
    const localIsStaff = () => !!scene.localUser && isStaff(scene.localUser.uid);
    function hostFor(game) {
        const users = scene.users || {};
        const state = game.gameState;
        const host = state && state.currentHostUid;
        const now = steadyNow(); // local timers only (never compared with saved times)
        const seated = Object.keys((state && state.players) || {}).filter(uid => users[uid]).sort();
        // Local timers: when this host started, and since when they've been sitting out.
        if (!game._hostWatch || game._hostWatch.uid !== host) game._hostWatch = { uid: host, since: now };
        if (state && state.hostSince) ageOf(state.hostSince, `host:${host}`); // start its age on this device's clock (see hostChangeAge)
        // Only time sitting out while a game is on counts (not lobby time).
        const out = !!host && !!(state && state.gameStarted) && seated.length > 0 && !seated.includes(host) && !isStaff(host, state);
        if (!out) game._hostOut = null;
        else if (!game._hostOut || game._hostOut.uid !== host) game._hostOut = { uid: host, since: now };
        if (host && users[host]) {
            game._hostGone = null;
            // The host keeps running the game until the replacement has saved itself as host, so
            // there is never a gap with nobody hosting while the clients' timers disagree.
            const local = scene.localUser && String(scene.localUser.uid);
            if (game._hostOut && now - game._hostOut.since >= HOST_AWAY_MS && local !== String(host)) return seated[0];
            return host;
        }
        if (host) {
            if (!game._hostGone || game._hostGone.uid !== host) game._hostGone = { uid: host, since: now };
            const loadedAt = game.readyTime || now;
            if (now - game._hostGone.since < HOST_GRACE_MS || now - loadedAt < HOST_GRACE_MS) return host;
        }
        // No host saved yet: nobody is elected in the first HOST_GRACE_MS after loading either, while
        // the user list and the saved state fill in.
        if (!host && (!game.readyTime || now - game.readyTime < HOST_GRACE_MS)) return null;
        return seated[0] || Object.keys(users).sort()[0] || null;
    }

    // --- Times from other players ---
    // Timestamps in the game state come from the clock of whoever wrote them, and players' clocks can
    // be minutes apart. So a stored timestamp is never compared with this device's clock: its age is
    // counted from when this device first saw it (as in UNO, Blackjack and HaH).
    // `event` names what the timestamp belongs to (whose turn, whose disconnect), so a new event
    // gets a fresh age even if its timestamp matches an earlier one.
    const firstSeen = new Map();
    function ageOf(ts, event = '') {
        const key = `${event}|${ts}`;
        if (!firstSeen.has(key)) firstSeen.set(key, steadyNow());
        return steadyNow() - firstSeen.get(key);
    }

    // --- Shared internet time ---
    // Players' clocks can be minutes apart, so times saved in the game (a turn's start, a deadline) can't be
    // compared with this device's clock directly. When the game loads it asks the internet for the time
    // (firer.at first, then public time servers) and netNow() is that time, kept running on a steady clock
    // (performance.now, which changing the device's clock doesn't move). If no source answers, netNow() is
    // this device's own clock and NET_TIME.synced stays false. A time saved in the game counts as internet
    // time only if it was saved with a matching internet-time copy beside it; anything else is timed from when this device first saw
    // it, as before. Every minute the steady clock is checked against the device's clock: if they have
    // drifted apart (the clock was changed, or the device slept), the time is asked for again, and until it
    // answers the game falls back to the device's clock. One check is shared by every FireRat game on the page.
    const NET_TIME = (() => {
        const w = typeof window !== 'undefined' ? window : {};
        if (w.__firerNetTime4) return w.__firerNetTime4;
        const mono = () => (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
        const clock = { synced: false, source: 'device', base: null, offset: 0, mono };
        const listeners = new Set();
        clock.onChange = fn => { listeners.add(fn); };
        const changed = () => { for (const fn of listeners) { try { fn(); } catch (e) { console.error(e); } } };
        w.__firerNetTime4 = clock;
        clock.now = () => clock.synced && clock.base ? clock.base.net + (mono() - clock.base.mono) : Date.now();
        // Asks one source; returns the internet time at the steady-clock moment the answer arrived (half the
        // round trip after the server read its clock).
        const ask = async (url, read) => {
            const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
            try {
                const m0 = mono();
                const res = await fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const server = await read(res);
                const m1 = mono();
                if (!Number.isFinite(server)) throw new Error('no time in the answer');
                return { net: server + (m1 - m0) / 2, mono: m1, wall: Date.now() };
            } finally { if (timer) clearTimeout(timer); }
        };
        const SOURCES = [
            // firer.at (GitHub Pages): its Date header, which a game can only read if the site lets other sites
            // see it (Access-Control-Expose-Headers: Date). It doesn't yet, so this is skipped quickly for now.
            ['firer.at', 'https://firer.at/', async r => { const d = r.headers.get('date'); return d ? Date.parse(d) + 500 : NaN; }], // whole seconds: +0.5 s on average
            // Public time servers that any website may ask (no key).
            ['timeapi.io', 'https://timeapi.io/api/time/current/zone?timeZone=UTC', async r => { const j = await r.json(); return Date.parse(String(j.dateTime).slice(0, 23) + 'Z'); }],
            ['utctime.app', 'https://utctime.app/api/now', async r => { const j = await r.json(); return Number(j.unix_ms); }],
            ['timezone.io', 'https://worldtime.timezone.io/api/timezone/Etc/UTC', async r => { const j = await r.json(); return Date.parse(j.utc_datetime); }],
            ['timeapi.io (again)', 'https://timeapi.io/api/time/current/zone?timeZone=UTC', async r => { const j = await r.json(); return Date.parse(String(j.dateTime).slice(0, 23) + 'Z'); }]
        ];
        const calibrate = async () => {
            if (typeof fetch !== 'function') return false;
            for (const [name, url, read] of SOURCES) {
                try {
                    const base = await ask(url, read);
                    if (Math.abs(base.net - base.wall) > 30 * 24 * 3600 * 1000) throw new Error('implausible time');
                    clock.base = base;
                    clock.offset = base.net - base.wall;
                    clock.synced = true;
                    clock.source = name;
                    console.log(`Internet time from ${name}: this device's clock is ${Math.round(-clock.offset)} ms off`);
                    return true;
                } catch (e) { console.warn(`Internet time from ${name} failed:`, e && e.message ? e.message : e); }
            }
            console.warn("No internet time: using this device's clock");
            return false;
        };
        let checking = true; // one lookup at a time, the first one included
        let failures = 0;
        const lookup = async () => {
            checking = true;
            const was = clock.synced;
            let ok = false;
            try { ok = await calibrate(); } finally { checking = false; }
            if (ok) failures = 0;
            else {
                clock.synced = false; // the old answer (if any) is dropped only now
                // Asked again after 1, 2, 4... minutes, at most every 10, by a timer of its own.
                failures++;
                setTimeout(() => { if (!checking && !clock.synced) lookup(); }, Math.min(600000, 60000 * 2 ** (failures - 1)));
            }
            if (was || clock.synced) changed();
            return ok;
        };
        clock.ready = lookup().then(ok => { if (!ok) changed(); return ok; });
        // While it has the time, every minute: has the device's clock drifted from the steady clock?
        setInterval(() => {
            if (checking || !clock.synced) return;
            const drift = Date.now() - (clock.base.wall + (mono() - clock.base.mono));
            if (Math.abs(drift) >= 2000) lookup();
        }, 60000);
        return clock;
    })();
    // This device's steady clock (ms), for timing things locally: changing the device's clock doesn't move it.
    const steadyNow = () => NET_TIME.mono();
    const netNow = () => Math.round(NET_TIME.now());

    // A time saved in the game state is internet time only if a copy of it is saved beside it under the same
    // name plus "Net" (turnStartTime and turnStartTimeNet). setNetTime() writes both; a device without
    // internet time writes null as the copy, and older versions don't write it at all, so their times don't
    // match their copy and are timed the old way.
    function setNetTime(obj, key, t = netNow()) {
        obj[key] = t;
        obj[key + 'Net'] = NET_TIME.synced ? t : null;
        return t;
    }
    // The same as an object's fields, for building one: { ...netField('hostSince') }.
    function netField(key, t = netNow()) {
        return { [key]: t, [key + 'Net']: NET_TIME.synced ? t : null };
    }
    // Whether obj[key] was saved as internet time (and this device has it too).
    function netSaved(obj, key) {
        const t = obj ? obj[key] : 0;
        return NET_TIME.synced && typeof t === 'number' && t > 0 && obj[key + 'Net'] === t;
    }
    // The last internet-time age read for each timer, and when (steady clock): if internet time is lost, the
    // timer carries on from that age instead of from when this device first saw it.
    const lastNetAge = new Map();
    function netAge(k, age) {
        lastNetAge.set(k, { age, at: steadyNow() });
        if (lastNetAge.size > 200) lastNetAge.delete(lastNetAge.keys().next().value);
        return age;
    }
    function keptAge(k, local) {
        const n = lastNetAge.get(k);
        return n ? n.age + (steadyNow() - n.at) : local;
    }
    // Age of a time saved in the game state (a turn's start, a disconnect, the host's start): by internet time
    // when it was saved as one and this device has it, so every player and a new host agree; otherwise from
    // when this device first saw it (ageOf).
    function savedAge(obj, key, event = '') {
        const t = obj ? obj[key] : 0;
        const local = ageOf(t, event); // always started: a timer never read by internet time counts from here
        return netSaved(obj, key) ? netAge(`${event}|${t}`, Math.max(0, netNow() - t)) : keptAge(`${event}|${t}`, local);
    }
    // --- AI players ---
    // The host can add AI players (ids starting "ai-") before a game, and picks how well they play
    // (state.aiLevel). The host plays their turns, a step at a time. When the table is full and a
    // person joins, they take an AI's seat straight away, hand, round and laid-down cards included.
    //   easy: draws from the deck, lays down its round when it has it, discards at random
    //   hard: takes the discard when it helps, keeps wilds and the cards that fit its round,
    //         hits on laid-down groups, and aims its skips at whoever is closest to going out
    // When a person leaves during a game (or is gone, or runs out of time), an AI plays on with their hand
    // (standInFor: their uid). JOIN gives them the seat back; the host can kick the AI out of the game
    // instead. These AIs go when the game ends.
    const AI_PREFIX = 'ai-';
    const isAIId = uid => typeof uid === 'string' && uid.startsWith(AI_PREFIX);

    // With only AI players left after everyone has left, a game is stopped after this long.
    const ALL_LEFT_MS = 2 * 60 * 1000;

    const TURN_STATE = {
        AWAITING_DRAW: 'AWAITING_DRAW',
        AWAITING_PLAY_OR_DISCARD: 'AWAITING_PLAY_OR_DISCARD',
        AWAITING_SKIP_TARGET: 'AWAITING_SKIP_TARGET'
    };

    const ROUNDS = [
        { id: 1, name: "Round 1: 2 sets of 3", reqs: [{type: 'set', count: 3}, {type: 'set', count: 3}] },
        { id: 2, name: "Round 2: 1 set of 3 + 1 run of 4", reqs: [{type: 'set', count: 3}, {type: 'run', count: 4}] },
        { id: 3, name: "Round 3: 1 set of 4 + 1 run of 4", reqs: [{type: 'set', count: 4}, {type: 'run', count: 4}] },
        { id: 4, name: "Round 4: 1 run of 7", reqs: [{type: 'run', count: 7}] },
        { id: 5, name: "Round 5: 1 run of 8", reqs: [{type: 'run', count: 8}] },
        { id: 6, name: "Round 6: 1 run of 9", reqs: [{type: 'run', count: 9}] },
        { id: 7, name: "Round 7: 2 sets of 4", reqs: [{type: 'set', count: 4}, {type: 'set', count: 4}] },
        { id: 8, name: "Round 8: 7 cards of 1 color", reqs: [{type: 'color', count: 7}] },
        { id: 9, name: "Round 9: 1 set of 5 + 1 set of 2", reqs: [{type: 'set', count: 5}, {type: 'set', count: 2}] },
        { id: 10, name: "Round 10: 1 set of 5 + 1 set of 3", reqs: [{type: 'set', count: 5}, {type: 'set', count: 3}] }
    ];

    // The orders a player can show their own hand in (SORT on the hand panel).
    const HAND_ORDERS = ['drawn', 'number', 'color'];

    const GAME_VARIATIONS = {
        STANDARD: 'STANDARD',
        ADVANCE_ALWAYS: 'ADVANCE_ALWAYS',
        EVENS_ONLY: 'EVENS_ONLY'
    };

    // --- Hearing distance ---
    // Sounds fade with the local player's distance from the game: full volume within `near` metres,
    // silent from `far` metres, so people elsewhere in the world aren't disturbed. The head position
    // comes from an empty object attached to the player's head (Unity reports where it is), or from
    // pose-update until that works. All the games on a page share one tracker.
    function headTracker() {
        if (window.BanterGamesHead) return window.BanterGamesHead;
        const head = window.BanterGamesHead = { marker: null, attaching: false, markerPos: null, posePos: null };
        const scene = BS.BanterScene.GetInstance();
        scene.On('pose-update', e => {
            const h = e && e.detail && e.detail.head;
            if (h && h.position) head.posePos = h.position;
        });
        const attach = async () => {
            const uid = scene.localUser && scene.localUser.uid;
            if (!uid || head.marker || head.attaching) return;
            head.attaching = true;
            try {
                const go = await new BS.GameObject("GameSoundsHead").Async();
                head.marker = go;
                if (typeof BS.AttachedObject === 'function') {
                    const point = BS.AvatarBoneName ? BS.AvatarBoneName.HEAD : 0;
                    const attached = await go.AddComponent(new BS.AttachedObject({ uid, avatarAttachmentPoint: point }));
                    await attached.Attach(uid);
                } else if (typeof scene.LegacyAttachObject === 'function' && BS.LegacyAttachmentPosition) {
                    await scene.LegacyAttachObject(go, uid, BS.LegacyAttachmentPosition.HEAD);
                } else {
                    return; // no way to attach here: pose-update only
                }
                const PN = BS.PN || BS.PropertyName;
                if (typeof go.WatchTransform === 'function' && PN) {
                    await go.WatchTransform([PN.position], t => {
                        if (head.marker === go && t && t.position) head.markerPos = t.position;
                    });
                }
            } finally {
                head.attaching = false;
            }
        };
        const tryAttach = () => attach().catch(e => console.warn("Game sounds: could not follow the head", e));
        // The SDK drops attachments when the player leaves, so the marker is made again when they
        // come back (a moment later, so the SDK is ready).
        scene.On('user-left', e => {
            if (!(e && e.detail && e.detail.isLocal)) return;
            try { if (head.marker) head.marker.Destroy(); } catch (err) { }
            head.marker = null;
            head.markerPos = null;
        });
        scene.On('user-joined', e => {
            if (e && e.detail && e.detail.isLocal && !head.marker) setTimeout(tryAttach, 5000);
        });
        (async () => {
            while (!scene.localUser || scene.localUser.uid === undefined) await new Promise(r => setTimeout(r, 500));
            await tryAttach();
        })();
        return head;
    }

    // 0-1: how loud a sound from `centre` (a world position) is for the local player.
    function distanceGain(centre, near, far) {
        const head = headTracker();
        const p = head.markerPos || head.posePos;
        if (!p || !centre) return 1; // not known yet, so play it
        const d = Math.hypot(p.x - centre.x, p.y - centre.y, p.z - centre.z);
        if (d <= near) return 1;
        if (!(far > near) || d >= far) return 0;
        const f = 1 - (d - near) / (far - near);
        return f * f;
    }

    // Deletes an object and everything in it. The SDK's page takes only the object itself off its list and
    // keeps all its children, so without this the list would grow with every rebuild.
    function destroyTree(obj) {
        try {
            const inside = new Map(); // each object's children
            for (const o of Object.values(obj.scene.objects)) {
                const id = String(o.parent);
                if (inside.has(id)) inside.get(id).push(o);
                else inside.set(id, [o]);
            }
            const forget = parent => {
                const id = String(parent.unityId);
                const children = parent.unityId ? inside.get(id) : null;
                if (!children) return;
                inside.delete(id);
                for (const o of children) {
                    forget(o);
                    o.Destroy(true); // off the page's list only: Unity deletes it along with obj
                }
            };
            forget(obj);
        } catch (e) { console.warn("Could not clear a deleted object's children", e); }
        obj.Destroy();
    }

    // --- Deleting the table when far away ---
    // Beyond `cull-distance` metres the whole table is deleted (its objects and UI panels), and it is
    // built again when the player comes back, so a game nobody is near costs next to nothing. It is
    // never shrunk to nothing instead: the SDK drops a panel whose scale is 0. The game logic and the
    // host duties keep running meanwhile; nothing in them may need the panels.
    function distanceSwitch(game) {
        const head = headTracker();
        const c = game.parseVector3(game.params.position);
        const centre = { x: c.x, y: c.y + 1, z: c.z }; // table height
        const far = game.params.cullDistance;
        let busy = false; // one change at a time: a player may turn round while the table is being built
        let retryAt = 0;
        const distance = () => {
            const p = head.markerPos || head.posePos;
            return p ? Math.hypot(p.x - centre.x, p.y - centre.y, p.z - centre.z) : null;
        };
        const show = async () => {
            try {
                await game.buildEnvironment();
            } catch (err) {
                await deleteTable(game); // whatever was built of it
                retryAt = steadyNow() + 10000;
                throw err;
            }
            game.culled = false;
            if (game.gameState) game.updateUI();
        };
        const check = async () => {
            const d = distance();
            if (busy || d === null || steadyNow() < retryAt) return;
            if (game.culled ? d >= far : d <= far + 1) return;
            busy = true;
            try {
                if (game.culled) {
                    await show();
                    game.log(`Table built (${d.toFixed(1)} m away).`);
                } else {
                    await deleteTable(game);
                    game.log(`Table deleted (${d.toFixed(1)} m away).`);
                }
            } catch (err) {
                console.warn("Building or deleting the table failed", err);
            } finally {
                busy = false;
            }
        };
        return {
            // Builds the table, unless the player is far from it. Their position can take a moment to
            // arrive; if it doesn't, the table is built anyway.
            async start() {
                game.culled = true;
                if (far > 0) {
                    for (let i = 0; i < 20 && distance() === null; i++) await new Promise(r => setTimeout(r, 250));
                    setInterval(check, 1000);
                    if (distance() > far) return;
                }
                busy = true;
                try { await show(); }
                catch (err) {
                    console.error("Building the table failed", err);
                    if (!(far > 0)) setTimeout(() => show().catch(e => console.error("Building the table failed", e)), 10000);
                }
                finally { busy = false; }
            }
        };
    }

    // Deletes the table. The panels' elements go first, one by one: deleting only the object leaves
    // them all in the page's list of elements, which would grow with every rebuild.
    async function deleteTable(game) {
        const { ui, root } = game;
        game.culled = true;
        game.ui = game.emptyUI();
        game.root = null;
        game.isConfirmationDialogOpen = false;
        game.confirmCallback = null;
        if (game.onTableDeleted) game.onTableDeleted();
        // Things still being added to the old table finish first, so none are left behind.
        await Promise.race([
            Promise.allSettled([game._infoButton, ...ui.slices.map(s => s.handBusy)]),
            new Promise(r => setTimeout(r, 8000))
        ]);
        for (const el of [...ui.slices.flatMap(s => [s.sRoot, s.hRoot]), ui.centralPanel && ui.centralPanel.rootEl]) {
            try { if (el) el.Destroy(); } catch (err) { console.warn("Deleting a panel failed", err); }
        }
        await new Promise(r => setTimeout(r, 60)); // let the elements go before their panels do
        if (root) destroyTree(root);
    }

    // A player's name as shown: without rich-text tags or line breaks, which upset the panels.
    const cleanName = n => String(n === undefined || n === null ? '' : n).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim() || 'Player';

    class Rummy10Game {
        constructor() {
            this.gameState = null;
            this.selectedCardIds = []; // Allow multi-select
            this.ui = this.emptyUI();
            this.isConfirmationDialogOpen = false;
            this.confirmCallback = null;
            this.targetList = null; // the open HIT or SKIP list (see openTargetList)
            this.notice = null; // a short message on the hand panel: { text, until }
            this.isMuted = false;
            this.handOrder = HAND_ORDERS.includes(this.loadChoice("hand-order")) ? this.loadChoice("hand-order") : 'drawn';
            this.turnSoundOff = this.loadChoice("turn-sound") === "off"; // the turn notice still shows without its sound
            this.playersInitiallyLoaded = {};
            this.firstSyncDone = false;

            const urlParams = new URLSearchParams(window.location.search);
            const getParam = (attr, defaultValue) => {
                return urlParams.get(attr) ||
                       (currentScript && currentScript.getAttribute(attr)) ||
                       (currentScript && currentScript.dataset?.[attr]) ||
                       defaultValue;
            };

            this.params = {
                position: getParam("position", "0 0 0"),
                volume: parseFloat(getParam("sound-volume", "0.4")), // 0-1; 0 = no sounds
                soundNear: parseFloat(getParam("sound-near", "2.5")), // metres: full volume within this
                soundFar: parseFloat(getParam("sound-far", "10")), // metres: silent from here
                cullDistance: parseFloat(getParam("cull-distance", "20")), // metres: the table is deleted beyond this (0 = never)
                rotation: getParam("rotation", "0 0 0"),
                instance: getParam("instance", "demo-rummy10"),
                debug: getParam("debug", "false") === "true"
            };
            if (isNaN(this.params.volume)) this.params.volume = 0.4;
            if (isNaN(this.params.soundNear)) this.params.soundNear = 2.5;
            if (isNaN(this.params.soundFar)) this.params.soundFar = 10;
            if (isNaN(this.params.cullDistance)) this.params.cullDistance = 20;
            this.stateKey = this.params.instance;
        }

        // Personal choices (the turn sound, the hand's order), kept on this device.
        loadChoice(name) {
            try { return window.localStorage.getItem(`rummy10-${name}`); } catch (e) { return null; }
        }
        saveChoice(name, value) {
            try { window.localStorage.setItem(`rummy10-${name}`, value); } catch (e) { }
        }

        wrapText(text, maxChars = 19) {
            if (!text) return "";
            const words = text.replace(/\n/g, ' ').split(/\s+/).filter(word => word.length > 0);
            const lines = [];
            let currentLine = "";

            for (const word of words) {
                const testLine = currentLine.length > 0 ? currentLine + " " + word : word;
                if (testLine.length > maxChars) {
                    if (currentLine.length > 0) {
                        lines.push(currentLine.trim());
                        currentLine = word;
                    } else {
                        lines.push(word);
                        currentLine = "";
                    }
                } else {
                    currentLine = testLine;
                }
            }

            if (currentLine.trim().length > 0) {
                lines.push(currentLine.trim());
            }

            return lines.join('\n');
        }

        // The panels and buttons while there is no table (see deleteTable).
        emptyUI() {
            return {
                slices: [],
                centralPanel: null,
                confirmButtonsRow: null,
                hitTargetModal: null,
                skipTargetModal: null,
                tableViews: [] // For showing laid down rounds
            };
        }

        parseVector3(str) {
            const parts = str.trim().split(/[\s,]+/).map(parseFloat);
            return new BS.Vector3(parts[0] || 0, parts[1] || 0, parts[2] || 0);
        }

        log(...args) {
            if (this.params.debug) console.log("[Rummy10 Banter]", ...args);
        }

        // A sound saved in the game state. The host plays its own at once, before the room echoes it back.
        playSoundOnce(sound) {
            this._playedSounds = this._playedSounds || [];
            const id = `${sound.file}|${sound.ts}`;
            if (this._playedSounds.includes(id)) return;
            this._playedSounds = [...this._playedSounds.slice(-19), id];
            this.playLocalSound(sound.file);
        }

        // anyDistance: a sound for the local player alone, heard also away from the table.
        playLocalSound(soundFile, anyDistance = false) {
            if (this.isMuted) return;
            const now = Date.now();
            this.audioTracker = this.audioTracker || {};
            if (this.audioTracker[soundFile] && now - this.audioTracker[soundFile] < 100) return;
            this.audioTracker[soundFile] = now;

            // The original recordings are in Assets/, the newer sounds in Assets/sfx/ (made by
            // sound-tools/make_sounds.py). A list means several takes, picked at random.
            const soundMap = {
                "join": "playerJoin.ogg",
                "leave": "sfx/leave.ogg",
                "start": "gameStart.ogg",
                "play_card": "card_flick.ogg",
                "draw_card": "sfx/draw.ogg",
                "meld": "sfx/meld.ogg",
                "win": "sfx/win.ogg",
                "pass": "sfx/pass.ogg",
                "your_turn": "ding ding.ogg"
            };
            let file = soundMap[soundFile];
            if (Array.isArray(file)) file = file[Math.floor(Math.random() * file.length)];
            const url = file && "https://rummy10.firer.at/Assets/" + encodeURI(file);
            if (!url) {
                this.log("Sound not found:", soundFile);
                return;
            }

            const audio = new Audio(url);
            audio.crossOrigin = "anonymous";
            // Quieter the further you are from the table (see distanceGain)
            const volume = this.params.volume * (anyDistance ? 1 : distanceGain(this.parseVector3(this.params.position), this.params.soundNear, this.params.soundFar));
            if (!(volume > 0.005)) return;
            audio.volume = Math.min(1, volume);
            audio.play().catch(e => this.log("Audio play failed: " + e.message));
        }

        // A notification from the app for the local player alone. Apps without it, and Play mode, show nothing.
        toast(text) {
            try {
                if (typeof scene.ShowToast === 'function') Promise.resolve(scene.ShowToast(text, { timeout: 5 })).catch(e => this.log("Toast failed:", e));
            } catch (e) { this.log("Toast failed:", e); }
        }

        // After any change to the game: tells the local player, once per turn, that it's their turn. The
        // table needn't be built (they may have walked off).
        noticeTurn() {
            const g = this.gameState;
            const uid = scene.localUser && scene.localUser.uid;
            // Out of time: an AI has just taken over the local player's hand.
            const standIn = g && uid ? this.standInOf(g, uid) : null;
            if (standIn && standIn.why === "time" && !this._toldStandIn) this.toast("Rummy 10: you ran out of time, so an AI is playing your hand. You can take your seat back at the table.");
            this._toldStandIn = !!standIn;
            if (!g || !uid || !g.gameStarted || g.winner || g.currentPlayerId !== uid || this.pauseLeft(g) !== null) return;
            const turn = `${g.gameNo || 0}|${g.turnNo || 0}`;
            if (this._noticedTurn === turn) return;
            this._noticedTurn = turn;
            if (g.turnState !== TURN_STATE.AWAITING_DRAW) return; // already under way
            this.toast("Rummy 10: it's your turn!");
            if (!this.turnSoundOff) this.playLocalSound("your_turn", true);
        }

        async init() {
            if (scene) return;
            scene = BS.BanterScene.GetInstance();

            if (!scene.unityLoaded) {
                await new Promise(resolve => {
                    scene.On("unity-loaded", resolve);
                    window.addEventListener("unity-loaded", resolve, { once: true });
                });
            }

            this.log("Initializing Rummy 10 Game...");
            await distanceSwitch(this).start(); // also starts following the head, for sound distance

            scene.On("space-state-changed", this.onSpaceStateChanged.bind(this));
            scene.On("user-left", this.onSpaceUserLeft.bind(this));
            this.sync();
            this.readyTime = steadyNow();

            setInterval(() => this.tick(), 1000);
        }

        async buildEnvironment() {
            const rootPos = this.parseVector3(this.params.position);
            const rootRot = this.parseVector3(this.params.rotation);
            this.root = await new BS.GameObject({ name: "Rummy10_Root", localPosition: rootPos, localEulerAngles: rootRot }).Async();

            const tableObj = await new BS.GameObject({ name: "Rummy10_TableBase", parent: this.root, localPosition: new BS.Vector3(0, 1, 0), localEulerAngles: new BS.Vector3(90, 0, 0) }).Async();
            await tableObj.AddComponent(new BS.BanterCircle({ radius: 1.5, segments: 32, thetaStart: 0, thetaLength: Math.PI * 2 }));
            await tableObj.AddComponent(new BS.BanterMaterial({ shaderName: "Standard", color: new BS.Vector4(0.08, 0.12, 0.08, 1) })); // Slightly green felt color

            const deckObj = await new BS.GameObject({ name: "Rummy10_DrawPile", parent: this.root, localPosition: new BS.Vector3(-0.2, 1.05, 0) }).Async();
            await deckObj.AddComponent(new BS.BanterBox({ width: 0.3, height: 0.1, depth: 0.2 }));
            await deckObj.AddComponent(new BS.BanterMaterial({ shaderName: "Standard", color: new BS.Vector4(0.15, 0.15, 0.15, 1) }));

            const discardObj = await new BS.GameObject({ name: "Rummy10_DiscardPile", parent: this.root, localPosition: new BS.Vector3(0.2, 1.05, 0) }).Async();
            await discardObj.AddComponent(new BS.BanterBox({ width: 0.3, height: 0.1, depth: 0.2 }));
            await discardObj.AddComponent(new BS.BanterMaterial({ shaderName: "Standard", color: new BS.Vector4(0.15, 0.15, 0.15, 1) }));

            this.ui.slices = [];
            for (let i = 0; i < MAX_PLAYERS; i++) {
                this.ui.slices.push(await this.buildPlayerSlice(i));
            }

            await this.buildCentralUI();
            this._infoButton = this.addInfoButton(); // not awaited: the game doesn't wait for the button
            this.log("Environment built.");
        }

        async buildPlayerSlice(index) {
            const angleDeg = (360 / MAX_PLAYERS) * index;
            const sliceRoot = await new BS.GameObject({
                name: `Rummy10_PlayerSlice_${index}`,
                parent: this.root,
                localEulerAngles: new BS.Vector3(0, angleDeg, 0)
            }).Async();

            const wedgeObj = await new BS.GameObject({ name: "Rummy10_Placemat", parent: sliceRoot, localPosition: new BS.Vector3(0, 1.01, 0), localEulerAngles: new BS.Vector3(90, 0, 0) }).Async();
            const sliceAngleRad = Math.PI * 2 / MAX_PLAYERS;
            await wedgeObj.AddComponent(new BS.BanterCircle({
                radius: 1.6,
                segments: 8,
                thetaStart: (Math.PI / 2) - (sliceAngleRad * 0.95) / 2,
                thetaLength: sliceAngleRad * 0.95
            }));
            const matNormal = await wedgeObj.AddComponent(new BS.BanterMaterial(
                "Unlit/Color", null, new BS.Vector4(0.15, 0.15, 0.15, 1), 0, false, "Rummy10_Wedge_" + index
            ));

            // Status UI
            const statusObj = await new BS.GameObject({
                name: "Rummy10_StatusUI", parent: sliceRoot, localPosition: new BS.Vector3(0, 1.15, 1.55), localEulerAngles: new BS.Vector3(35, 180, 0), localScale: new BS.Vector3(0.10, 0.10, 0.10)
            }).Async();
            const sPanel = await statusObj.AddComponent(new BS.BanterUI(new BS.Vector2(850, 130), false));
            const sRoot = sPanel.CreateVisualElement(); await sRoot.Async();
            sRoot.SetStyles({
                backgroundColor: 'rgba(0, 0, 0, 0.8)', display: 'none', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', width: '100%', height: '100%',
                paddingTop: '10px', paddingRight: '10px', paddingBottom: '10px', paddingLeft: '10px', borderRadius: '40px', borderWidth: '4px', borderColor: 'rgba(102, 102, 102, 1)'
            });
            const nameText = sPanel.CreateLabel(undefined, sRoot); await nameText.Async();
            nameText.text = "Empty Seat";
            nameText.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'white', fontSize: '22px', fontWeight: 'bold', marginRight: '20px', whiteSpace: 'normal', textAlign: 'center' });
            const roundText = sPanel.CreateLabel(undefined, sRoot); await roundText.Async();
            roundText.text = "";
            roundText.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'cyan', fontSize: '22px', marginRight: '30px' });
            const statusText = sPanel.CreateLabel(undefined, sRoot); await statusText.Async();
            statusText.text = "";
            statusText.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgba(255, 204, 0, 1)', fontSize: '25px', marginRight: '30px' });
            const timerText = sPanel.CreateLabel(undefined, sRoot); await timerText.Async();
            timerText.text = "";
            timerText.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgba(255, 51, 51, 1)', fontSize: '20px', fontWeight: 'bold' });

            return {
                root: sliceRoot, wedgeMat: matNormal,
                statusObj, sRoot, nameText, roundText, statusText, timerText,
                handReady: false, handParts: null, handBusy: null // (see showHandPanel)
            };
        }

        // The hand panel is large and only its own player sees it, so it exists only at the local
        // player's seat: it is built when they sit down there and deleted when they leave it.
        showHandPanel(slice, index, wanted) {
            if (slice.handBusy || slice.handReady === wanted || Date.now() < (slice.handRetryAt || 0)) return;
            slice.handBusy = (async () => {
                let done = false;
                try {
                    if (wanted) {
                        Object.assign(slice, await this.buildHand(slice));
                        slice.handReady = true;
                    } else await this.deleteHand(slice);
                    done = true;
                } catch (err) {
                    console.warn("[Rummy10 Banter] The hand panel could not be built or deleted:", err);
                    slice.handRetryAt = Date.now() + 5000;
                    await this.deleteHand(slice).catch(() => { });
                    // Try again then, if this is still the table (updateUI decides whether the panel is still wanted).
                    setTimeout(() => { if (this.ui.slices[index] === slice) this.updateUI(); }, Math.max(0, slice.handRetryAt - Date.now()) + 50);
                }
                slice.handBusy = null;
                if (done && this.ui.slices[index] === slice) this.updateUI();
            })();
        }

        async deleteHand(slice) {
            if (this.targetList && this.targetList.slice === slice) this.closeTargetList();
            const parts = slice.handParts;
            slice.handReady = false;
            slice.handParts = slice.hRoot = null;
            slice.hitButtons = slice.skipButtons = null;
            if (!parts) return;
            // The elements first: deleting only the object would leave them in the page's list.
            try { if (parts.hRoot) parts.hRoot.Destroy(); } catch (err) { console.warn(err); }
            await new Promise(r => setTimeout(r, 60));
            destroyTree(parts.handObj);
        }

        // Floating and tilted towards its player.
        async buildHand(slice) {
            const handObj = await new BS.GameObject({
                name: "Rummy10_HandUI", parent: slice.root, localPosition: new BS.Vector3(0, 1.35, 1.18), localEulerAngles: new BS.Vector3(60, 180, 0), localScale: new BS.Vector3(0.08, 0.08, 0.08)
            }).Async();
            slice.handParts = { handObj }; // so a half-built hand can be deleted too
            const hPanel = await handObj.AddComponent(new BS.BanterUI(new BS.Vector2(1100, 900), false));
            const hRoot = hPanel.CreateVisualElement();
            slice.handParts.hRoot = hRoot;
            await hRoot.Async();
            hRoot.SetStyles({
                backgroundColor: 'rgba(25, 25, 25, 0.93)', display: 'none', flexDirection: 'column', alignItems: 'center', width: '100%', height: '100%',
                paddingTop: '20px', paddingRight: '20px', paddingBottom: '20px', paddingLeft: '20px', borderRadius: '25px', borderWidth: '3px', borderColor: 'rgba(102, 102, 102, 1)'
            });

            if (hRoot.parent && hRoot.parent.SetStyles) hRoot.parent.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)' });

            const actionsRow = hPanel.CreateVisualElement(hRoot); await actionsRow.Async();
            actionsRow.SetStyles({ display: 'flex', width: '100%', flexDirection: 'row', marginBottom: '20px', backgroundColor: 'rgba(0, 0, 0, 0)', flexWrap: 'wrap', justifyContent: 'center' });

            const selectionLabel = hPanel.CreateLabel(undefined, actionsRow); await selectionLabel.Async();
            selectionLabel.text = "";
            selectionLabel.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'white', fontSize: '24px', fontWeight: 'bold', marginRight: '20px', paddingTop: '15px' });

            const createBtn = async (pnl, parent, text, color, handler) => {
                const btn = pnl.CreateButton(parent); await btn.Async();
                btn.text = text;
                btn.SetStyles({ backgroundColor: color, color: 'white', paddingTop: '15px', paddingBottom: '15px', paddingLeft: '20px', paddingRight: '20px', borderRadius: '12px', fontSize: '22px', borderWidth: '0px', marginTop: '5px', marginRight: '5px', marginBottom: '5px', marginLeft: '5px' });
                btn.OnClick(handler);
                return btn;
            };

            const drawDeckBtn = await createBtn(hPanel, actionsRow, "DRAW (DECK)", "#2196F3", () => {
                this.sendAction("draw-deck");
            });
            const drawDiscardBtn = await createBtn(hPanel, actionsRow, "DRAW (DISCARD)", "#9C27B0", () => {
                this.sendAction("draw-discard");
            });
            const layDownBtn = await createBtn(hPanel, actionsRow, "LAY DOWN ROUND", "#4CAF50", () => {
                if (this.selectedCardIds.length > 0) {
                    this.sendAction("lay-down-round", { cardIds: this.selectedCardIds });
                    this.selectedCardIds = [];
                }
            });
            const hitBtn = await createBtn(hPanel, actionsRow, "HIT", "#FF9800", () => {
                if (this.selectedCardIds.length === 1) {
                    this.openTargetList("hit");
                } else if (this.selectedCardIds.length > 1) {
                    this.log("Can only hit with one card at a time for now");
                }
            });
            const discardBtn = await createBtn(hPanel, actionsRow, "DISCARD", "#F44336", () => {
                if (this.selectedCardIds.length === 1) {
                    const localPlayer = this.gameState.players[scene.localUser.uid];
                    const cardToPlay = localPlayer.hand.find(c => c.id === this.selectedCardIds[0]);
                    
                    if (cardToPlay && cardToPlay.type === "skip") {
                        this.openTargetList("skip");
                    } else {
                        this.sendAction("discard", { cardId: this.selectedCardIds[0] });
                        this.selectedCardIds = [];
                    }
                }
            });
            const hintBtn = await createBtn(hPanel, actionsRow, "HINT", "#00BCD4", () => {
                this.handleHintClick();
            });
            const turnIndicatorBtn = await createBtn(hPanel, actionsRow, "WAITING...", "#444444", () => {});
            const nextHandBtn = await createBtn(hPanel, actionsRow, "NEXT HAND NOW", "#4CAF50", () =>
                this.sendAction("next-hand", { hand: this.gameState && this.gameState.handNo }));
            const sortText = () => `SORT: ${this.handOrder.toUpperCase()}`;
            const sortBtn = await createBtn(hPanel, actionsRow, sortText(), "#607D8B", () => {
                this.handOrder = HAND_ORDERS[(HAND_ORDERS.indexOf(this.handOrder) + 1) % HAND_ORDERS.length];
                this.saveChoice("hand-order", this.handOrder);
                sortBtn.text = sortText();
                this.updateUI();
            });
            const turnSoundText = () => this.turnSoundOff ? "TURN SOUND: OFF" : "TURN SOUND: ON";
            const turnSoundBtn = await createBtn(hPanel, actionsRow, turnSoundText(), "#607D8B", () => {
                this.turnSoundOff = !this.turnSoundOff;
                this.saveChoice("turn-sound", this.turnSoundOff ? "off" : "on");
                turnSoundBtn.text = turnSoundText();
            });

            const cardsScroll = hPanel.CreateScrollView(hRoot); await cardsScroll.Async();
            cardsScroll.SetStyles({ width: '100%', height: '700px', backgroundColor: 'rgba(0, 0, 0, 0)', marginBottom: '10px', overflow: 'scroll' });

            const cardsGrid = hPanel.CreateVisualElement(cardsScroll); await cardsGrid.Async();
            cardsGrid.SetStyles({ display: 'flex', flexWrap: 'wrap', flexDirection: 'row', justifyContent: 'center', width: '100%', backgroundColor: 'rgba(0, 0, 0, 0)' });

            const cardUIs = [];
            for (let i = 0; i < MAX_HAND_CARDS; i++) {
                const cardContainer = hPanel.CreateVisualElement(cardsGrid); await cardContainer.Async();
                cardContainer.SetStyles({
                    display: 'none', width: '180px', height: '210px', backgroundColor: 'rgba(51, 51, 51, 1)', paddingTop: '10px', paddingRight: '10px', paddingBottom: '10px', paddingLeft: '10px',
                    borderRadius: '12px', borderWidth: '4px', borderColor: 'rgba(170, 170, 170, 1)', flexDirection: 'column',
                    alignItems: 'flex-start', marginTop: '5px', marginRight: '10px', marginBottom: '10px', marginLeft: '5px'
                });
                const cardLabel = hPanel.CreateLabel("", cardContainer); await cardLabel.Async();
                cardLabel.SetStyles({ backgroundColor: 'rgba(0,0,0,0)', width: '100%', height: '100%', color: '#000000', fontSize: '30px', fontWeight: 'bold', textAlign: 'center' });
                const cardUI = { container: cardContainer, label: cardLabel, cardId: null }; // cardId: the card it shows
                cardContainer.OnClick(() => this.onCardClick(cardUI.cardId));
                cardUIs.push(cardUI);
            }

            // Hit Modal
            const hitModal = hPanel.CreateVisualElement(hRoot); await hitModal.Async();
            hitModal.SetStyles({
                display: 'none', position: 'absolute', top: '0', left: '0', width: '100%', height: '100%', // over the whole hand, so nothing behind it can be clicked
                backgroundColor: 'rgba(0, 0, 0, 0.9)', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', paddingTop: '20px', paddingRight: '20px', paddingBottom: '20px', paddingLeft: '20px', borderRadius: '25px'
            });
            const hitMsg = hPanel.CreateLabel("Add this card to which group?", hitModal); await hitMsg.Async();
            hitMsg.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'white', fontSize: '36px', marginBottom: '20px', fontWeight: 'bold' });
            
            const hitScroll = hPanel.CreateScrollView(hitModal); await hitScroll.Async();
            hitScroll.SetStyles({ width: '100%', height: '600px', backgroundColor: 'rgba(0,0,0,0)', marginBottom: '20px' });
            const hitOptionsGrid = hPanel.CreateVisualElement(hitScroll); await hitOptionsGrid.Async();
            hitOptionsGrid.SetStyles({ display: 'flex', flexDirection: 'column', width: '100%', alignItems: 'center' });
            
            const hitCancelBtn = await createBtn(hPanel, hitModal, "CANCEL", "#F44336", () => this.closeTargetList());

            // Skip Modal
            const skipModal = hPanel.CreateVisualElement(hRoot); await skipModal.Async();
            skipModal.SetStyles({
                display: 'none', position: 'absolute', top: '0', left: '0', width: '100%', height: '100%',
                backgroundColor: 'rgba(0, 0, 0, 0.9)', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', paddingTop: '20px', paddingRight: '20px', paddingBottom: '20px', paddingLeft: '20px', borderRadius: '25px'
            });
            const skipMsg = hPanel.CreateLabel("Select Player to Skip", skipModal); await skipMsg.Async();
            skipMsg.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'white', fontSize: '36px', marginBottom: '20px', fontWeight: 'bold' });
            
            const skipOptionsGrid = hPanel.CreateVisualElement(skipModal); await skipOptionsGrid.Async();
            skipOptionsGrid.SetStyles({ display: 'flex', flexDirection: 'column', width: '100%', alignItems: 'center', marginBottom: '20px' });

            const skipCancelBtn = await createBtn(hPanel, skipModal, "CANCEL", "#F44336", () => this.closeTargetList());

            return {
                handObj, hRoot, actionsRow, selectionLabel, cardsGrid, cardUIs,
                drawDeckBtn, drawDiscardBtn, layDownBtn, hitBtn, discardBtn, hintBtn, turnIndicatorBtn, nextHandBtn,
                hPanel, hitModal, hitOptionsGrid, skipModal, skipOptionsGrid
            };
        }

        // FireRat's shared (i) info button (credits, setup guide, donate) in the central panel's top
        // right corner. Optional: if game-info.js doesn't load within a few seconds, there's no button.
        async addInfoButton() {
            const c = this.ui.centralPanel;
            if (!c) return;
            const gameInfo = window.FireGameInfo || await new Promise((resolve) => {
                const s = document.createElement('script');
                s.src = 'https://firer.at/donate/game-info.js';
                s.onload = () => resolve(window.FireGameInfo || null);
                s.onerror = () => { console.log('No info button: game-info.js did not load'); resolve(null); };
                setTimeout(() => resolve(window.FireGameInfo || null), 5000);
                document.head.appendChild(s);
            });
            if (!gameInfo || this.ui.centralPanel !== c) return; // (or the table was deleted meanwhile)
            try {
                await gameInfo.attach({
                    panel: c.panel, root: c.rootEl, anchor: c.obj, anchorScale: 0.15,
                    panelPixels: [1000, 1100], fontScale: 1.6,
                    mount: { parent: this.root, position: [0, 2.0, 0], parentScale: 1 },
                    game: 'Rummy 10', guideUrl: 'https://rummy10.firer.at/'
                });
            } catch (e) { console.log('Rummy 10: could not add the info button: ' + (e && e.message || e)); }
        }

        async buildCentralUI() {
            const centralObj = await new BS.GameObject({ name: "Rummy10_CentralUI", parent: this.root, localPosition: new BS.Vector3(0, 2.0, 0), localScale: new BS.Vector3(0.15, 0.15, 0.15) }).Async();
            let centralBillboardObj = await centralObj.AddComponent(new BS.BanterBillboard({ smoothing: 1, enableXAxis: false, enableYAxis: true }));
            centralBillboardObj.enableXAxis = false;

            const panel = await centralObj.AddComponent(new BS.BanterUI(new BS.Vector2(1000, 1100), false));
            const rootEl = panel.CreateVisualElement(); await rootEl.Async();
            rootEl.SetStyles({
                backgroundColor: 'rgba(10, 10, 10, 0.95)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-start',
                paddingTop: '20px', paddingRight: '20px', paddingBottom: '20px', paddingLeft: '20px', borderRadius: '25px', borderWidth: '4px', borderColor: 'rgba(74, 78, 105, 1)', width: '100%', height: '100%',
                position: 'absolute', top: '0', left: '0'
            });

            if (rootEl.parent && rootEl.parent.SetStyles) rootEl.parent.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)' });
            this.ui.centralPanel = { obj: centralObj, panel, rootEl };

            const title = panel.CreateLabel(undefined, rootEl); await title.Async();
            title.text = "RUMMY 10";
            title.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'white', fontSize: '48px', fontWeight: 'bold', marginBottom: '10px' });
            this.ui.titleLabel = title;

            const statusLabel = panel.CreateLabel(undefined, rootEl); await statusLabel.Async();
            statusLabel.text = "";
            statusLabel.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: '#ffcc00', fontSize: '24px', marginBottom: '10px', display: 'none' });
            this.ui.statusLabel = statusLabel;

            const buttonsRow = panel.CreateVisualElement(rootEl); await buttonsRow.Async();
            buttonsRow.SetStyles({ display: 'flex', width: '100%', flexDirection: 'row', marginBottom: '15px', backgroundColor: 'rgba(0, 0, 0, 0)', flexWrap: 'wrap', justifyContent: 'center' });

            const createBtn = async (parent, text, color, handler) => {
                const btn = panel.CreateButton(parent); await btn.Async();
                if (btn.parent && btn.parent.SetStyles) btn.parent.SetStyles({ backgroundColor: 'rgba(0,0,0,0)', backgroundImage: 'none' });
                btn.text = text;
                btn.SetStyles({ backgroundColor: color, color: 'white', paddingTop: '15px', paddingBottom: '15px', paddingLeft: '30px', paddingRight: '30px', borderRadius: '8px', fontSize: '24px', borderWidth: '0px', backgroundImage: 'none', marginTop: '8px', marginRight: '8px', marginBottom: '8px', marginLeft: '8px' });
                btn.OnClick(handler);
                return btn;
            };

            this.ui.joinBtn = await createBtn(buttonsRow, "JOIN GAME", "#2196F3", () => { if (!this._tableFull) this.sendAction("join-game"); });
            this.ui.dealBtn = await createBtn(buttonsRow, "START GAME", "#4CAF50", () => this.sendAction("start-game"));
            this.ui.nextHandBtn = await createBtn(buttonsRow, "NEXT HAND NOW", "#4CAF50", () => this.sendAction("next-hand", { hand: this.gameState && this.gameState.handNo }));
            this.ui.leaveBtn = await createBtn(buttonsRow, "LEAVE GAME", "#F44336", () => this.sendAction("leave-game"));
            this.ui.addAIBtn = await createBtn(buttonsRow, "+ AI", "#6a1b9a", () => this.sendAction("add-ai", { at: Date.now(), id: AI_PREFIX + Math.random().toString(36).slice(2, 8) }));
            this.ui.removeAIBtn = await createBtn(buttonsRow, "- AI", "#4a148c", () => {
                // Names the AI to remove, so a retried write can't remove a second one.
                const ais = Object.keys((this.gameState && this.gameState.players) || {}).filter(isAIId);
                if (ais.length) this.sendAction("remove-ai", { target: ais[ais.length - 1] });
            });
            this.ui.kickAIBtn = await createBtn(buttonsRow, "KICK AI", "#4a148c", () => {
                this._kickOpen = true;
                this.updateUI();
            });
            this.ui.aiLevelBtn = await createBtn(buttonsRow, "AI: HARD", "#7b1fa2", () =>
                this.sendAction("set-ai-level", { level: this.gameState && this.gameState.aiLevel === 'easy' ? 'hard' : 'easy', rev: ((this.gameState && this.gameState.aiLevelRev) || 0) + 1 }));
            this.ui.muteBtn = await createBtn(buttonsRow, this.isMuted ? "🔇" : "🔊", "#607D8B", () => {
                this.isMuted = !this.isMuted;
                this.ui.muteBtn.text = this.isMuted ? "🔇" : "🔊";
            });
            this.ui.claimHostBtn = await createBtn(buttonsRow, "CLAIM HOST", "#e69900", () => this.onHostButton(this.ui.claimHostBtn));
            this.ui.variationBtn = await createBtn(buttonsRow, "MODE: STANDARD", "#607D8B", () => {
                if (this.isHost() && (!this.gameState || !this.gameState.gameStarted)) {
                    let modes = Object.values(GAME_VARIATIONS);
                    let currentIdx = modes.indexOf(this.gameState?.gameVariation || GAME_VARIATIONS.STANDARD);
                    let nextMode = modes[(currentIdx + 1) % modes.length];
                    this.updateState({ gameVariation: nextMode });
                }
            });
            this.ui.howToPlayBtn = await createBtn(buttonsRow, "HOW TO PLAY", "#9C27B0", () => this.openHowToPlayUI());

            const topCardContainer = panel.CreateVisualElement(rootEl); await topCardContainer.Async();
            topCardContainer.SetStyles({
                display: 'none', width: '220px', height: '260px', backgroundColor: 'rgba(0, 0, 0, 0.9)',
                paddingTop: '15px', paddingRight: '15px', paddingBottom: '15px', paddingLeft: '15px', borderRadius: '15px', borderWidth: '10px', borderColor: 'rgba(0, 0, 0, 1)',
                marginBottom: '15px', flexDirection: 'column', alignItems: 'center', justifyContent: 'center'
            });
            const topCardLabel = panel.CreateLabel(undefined, topCardContainer); await topCardLabel.Async();
            topCardLabel.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', width: '100%', height: '100%', color: 'black', fontSize: '42px', fontWeight: 'bold', textAlign: 'center' });
            this.ui.currentCard = { container: topCardContainer, label: topCardLabel };

            const tableScroll = panel.CreateScrollView(rootEl); await tableScroll.Async();
            tableScroll.SetStyles({ width: '100%', height: '400px', backgroundColor: 'rgba(20,20,20,0.8)', borderRadius: '15px', paddingTop: '15px', paddingRight: '15px', paddingBottom: '15px', paddingLeft: '15px', overflow: 'scroll', marginBottom: '10px' });
            
            const tableGrid = panel.CreateVisualElement(tableScroll); await tableGrid.Async();
            tableGrid.SetStyles({ display: 'flex', flexDirection: 'column', width: '100%', backgroundColor: 'rgba(0,0,0,0)' });
            this.ui.tableGrid = tableGrid;

            const tableLabel = panel.CreateLabel("", tableGrid); await tableLabel.Async();
            tableLabel.SetStyles({ color: 'white', fontSize: '24px', whiteSpace: 'normal', backgroundColor: 'rgba(0,0,0,0)' });
            this.ui.tableLabel = tableLabel;

            const winnerLabel = panel.CreateLabel(undefined, rootEl); await winnerLabel.Async();
            winnerLabel.text = "";
            winnerLabel.SetStyles({ display: 'none', backgroundColor: 'rgba(0, 0, 0, 0)', color: '#ffcc00', fontSize: '40px', fontWeight: 'bold', paddingTop: '10px', paddingBottom: '10px', paddingLeft: '30px', paddingRight: '30px', borderRadius: '50px' });
            this.ui.winnerLabel = winnerLabel;

            await this.buildKickList(panel, rootEl, createBtn);
            await this.buildHowToPlayUI(panel, rootEl, createBtn);
        }

        // The host's list of the AI players in the game, to kick one out.
        async buildKickList(panel, rootEl, createBtn) {
            const overlay = panel.CreateVisualElement(rootEl); await overlay.Async();
            overlay.SetStyles({
                display: 'none', position: 'absolute', top: '0', left: '0', width: '100%', height: '100%',
                backgroundColor: 'rgba(10, 10, 10, 0.98)', flexDirection: 'column', alignItems: 'center', paddingTop: '40px'
            });
            const title = panel.CreateLabel(undefined, overlay); await title.Async();
            title.text = "KICK WHICH AI OUT OF THE GAME?\nIts cards go under the discard pile.";
            title.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0)', color: 'white', fontSize: '30px', marginBottom: '20px', fontWeight: 'bold', textAlign: 'center' });
            const row = panel.CreateVisualElement(overlay); await row.Async();
            row.SetStyles({ display: 'flex', width: '100%', flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', backgroundColor: 'rgba(0, 0, 0, 0)', marginBottom: '20px' });
            const buttons = [];
            for (let i = 0; i < MAX_PLAYERS; i++) {
                const entry = { button: null, id: null };
                entry.button = await createBtn(row, "", "#F44336", () => {
                    if (!this._kickOpen || !entry.id) return;
                    this._kickOpen = false;
                    this.sendAction("remove-ai", { target: entry.id });
                    this.updateUI();
                });
                buttons.push(entry);
            }
            await createBtn(overlay, "CANCEL", "#607D8B", () => {
                this._kickOpen = false;
                this.updateUI();
            });
            this.ui.kickList = { overlay, buttons };
        }

        updateKickList(ais) {
            const list = this.ui.kickList;
            if (!ais.length) this._kickOpen = false;
            if (!list) return;
            list.overlay.SetStyles({ display: this._kickOpen ? 'flex' : 'none' });
            if (!this._kickOpen) return;
            list.buttons.forEach((entry, i) => {
                entry.id = ais[i] ? ais[i].id : null;
                if (ais[i]) entry.button.text = ais[i].name.toUpperCase();
                entry.button.SetStyles({ display: ais[i] ? 'flex' : 'none' });
            });
        }

        async buildHowToPlayUI(panel, rootEl, createBtn) {
            this.ui.howToPlayOverlay = panel.CreateVisualElement(rootEl);
            await this.ui.howToPlayOverlay.Async();
            this.ui.howToPlayOverlay.SetStyles({
                display: 'none', position: 'absolute', top: '0', left: '0', width: '100%', height: '100%',
                backgroundColor: 'rgba(10, 10, 10, 0.98)', flexDirection: 'column', alignItems: 'center',
                paddingTop: '40px', zIndex: '90'
            });

            const title = panel.CreateLabel(undefined, this.ui.howToPlayOverlay);
            await title.Async();
            title.text = "HOW TO PLAY";
            title.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0.3)', color: 'white', fontSize: '42px', marginBottom: '20px', fontWeight: 'bold' });

            const scrollArea = panel.CreateScrollView(this.ui.howToPlayOverlay);
            await scrollArea.Async();
            scrollArea.SetStyles({
                width: '900px', height: '800px', backgroundColor: 'rgba(0,0,0,0.97)',
                overflow: 'scroll', marginBottom: '20px',
                paddingTop: '20px', paddingRight: '20px', paddingBottom: '20px', paddingLeft: '20px', borderRadius: '15px'
            });
            
            if (scrollArea.parent && scrollArea.parent.SetStyles) {
                scrollArea.parent.SetStyles({ backgroundColor: 'rgba(0, 0, 0, 0.98)', backgroundImage: 'none' });
            }

            const rulesText = panel.CreateLabel(undefined, scrollArea);
            await rulesText.Async();
            rulesText.text = `<color=#ffcc00><b>OBJECTIVE & WINNING</b></color>
Be the first to complete all 10 Rounds! If multiple players complete Round 10 in the same round, the player with the lowest total score wins. 

<color=#ffcc00><b>ON YOUR TURN</b></color>
<b>1. DRAW:</b> Pick up 1 card from the deck or the discard pile.
<b>2. LAY DOWN:</b> If you have the exact cards for your current Round, lay them down on the table.
<b>3. HIT:</b> If you have already laid down your Round, you may "hit" by playing extra valid cards onto any player's laid down Round.
<b>4. DISCARD:</b> You must discard exactly 1 card to end your turn.
You get a notification and a sound when it's your turn (<b>TURN SOUND</b> turns the sound off). <b>SORT</b> orders your hand by number or color.

<color=#ffcc00><b>DEFINITIONS</b></color>
• <b>Sets:</b> Two or more cards with the same number. 
<i>Example: Three "7s" and three "10s". 
Cards can be any combination of colors.</i>
• <b>Runs:</b> Four or more cards numbered in order. 
<i>Example: "3", "4", "5", "6". 
Cards can be any combination of colors.</i>
• <b>All One Color:</b> Cards of the exact same color. 
<i>Example: Seven green cards. 
They do not need to be in numerical order.</i>

<color=#ffcc00><b>THE 10 ROUNDS</b></color>
<i>(A <b>Set</b> is 2+ cards of the same number. A <b>Run</b> is 4+ cards in numerical order.)</i>
  1. 2 Sets of 3
  2. 1 Set of 3 + 1 Run of 4
  3. 1 Set of 4 + 1 Run of 4
  4. 1 Run of 7
  5. 1 Run of 8
  6. 1 Run of 9
  7. 2 Sets of 4
  8. 7 Cards of 1 Color
  9. 1 Set of 5 + 1 Set of 2
  10. 1 Set of 5 + 1 Set of 3

<color=#ffcc00><b>HITTING & GOING OUT</b></color>
After laying down your Round, try to "go out" (empty your hand) as fast as possible by <b>Hitting</b>! 
Hitting is adding valid cards to any laid down Round (e.g. adding a '4' to a set of 4s). 
The table shows what each group takes, and your cards that fit one say <b>+ HIT</b>. 

The first person to go out ends the round. The result shows for 20 seconds, or until the host presses <b>NEXT HAND NOW</b>. 
The next hand starts one seat further round the table. 
Everyone who successfully laid down a Round advances to the next Round! If you failed to lay down, you must try that Round again.

<color=#ffcc00><b>SPECIAL CARDS</b></color>
<b>WILD CARDS:</b> Can represent any number or color to help complete a Round or hit.
<b>SKIP CARDS:</b> Discard this to skip a target player's next turn. You cannot use Skips in a Round.

<color=#ffcc00><b>SCORING</b></color>
When someone goes out, everyone else counts the points left in their hand. (Lower is better!)
  • <b>Cards 1-9:</b> 5 points
  • <b>Cards 10-12:</b> 10 points
  • <b>Skip Cards:</b> 15 points
  • <b>Wild Cards:</b> 25 points

<color=#ffcc00><b>LEAVING</b></color>
If you leave during a game or run out of time, an AI plays on with your hand. Press <b>TAKE BACK YOUR SEAT</b> to carry on. The host can remove it with <b>KICK AI</b>, and at a full table a new player can take the seat if no other AI's seat is left.`;
            rulesText.SetStyles({ 
                color: 'white', fontSize: '28px', whiteSpace: 'normal', 
                backgroundColor: 'rgba(0,0,0,0)', width: '99%',
                textAlign: 'center'
            });

            const btnsRow = panel.CreateVisualElement(this.ui.howToPlayOverlay);
            await btnsRow.Async();
            btnsRow.SetStyles({ display: 'flex', flexDirection: 'row', backgroundColor: 'rgba(0,0,0,0)' });

            await createBtn(btnsRow, "CLOSE", "#F44336", () => {
                this.closeHowToPlayUI();
            });
        }

        openHowToPlayUI() {
            if(this.ui.howToPlayOverlay) this.ui.howToPlayOverlay.SetStyles({ display: 'flex' });
        }

        closeHowToPlayUI() {
            if(this.ui.howToPlayOverlay) this.ui.howToPlayOverlay.SetStyles({ display: 'none' });
        }

        // Helper to get card text for Round 10
        getCardText(card) {
            if (!card) return "";
            if (card.type === "wild") return "WILD";
            if (card.type === "skip") return "SKIP";
            return `${card.color.toUpperCase()}\n${card.value}`;
        }

        getCardColor(card) {
            if (!card) return 'rgba(153, 153, 153, 1)';
            if (card.type === "wild") return 'rgba(255, 215, 0, 1)';
            if (card.type === "skip") return 'rgba(167, 167, 167, 1)';
            switch (card.color) {
                case 'red': return 'rgba(255, 0, 0, 1)';
                case 'blue': return 'rgba(0, 119, 255, 1)';
                case 'green': return 'rgba(0, 255, 0, 1)';
                case 'yellow': return 'rgba(255, 255, 0, 1)';
                default: return 'rgba(223, 223, 223, 1)';
            }
        }

        // Helper function to map card colors to hex codes for UI text
        getHexColor(colorName) {
            switch (colorName) {
                case 'red': return '#FF0000';
                case 'blue': return '#0077FF';
                case 'green': return '#00FF00';
                case 'yellow': return '#FFFF00';
                case 'black': return '#000000';
                default: return '#FFFFFF';
            }
        }

        // Helper function to sort cards for display
        sortCardsForDisplay(cards) {
            return [...cards].sort((a, b) => {
                const typeOrder = { 'number': 1, 'skip': 2, 'wild': 3 };
                if (typeOrder[a.type] !== typeOrder[b.type]) {
                    return typeOrder[a.type] - typeOrder[b.type];
                }

                if (a.type === 'number' && b.type === 'number') {
                    const valA = parseInt(a.value);
                    const valB = parseInt(b.value);
                    if (valA !== valB) return valA - valB;
                    return a.color.localeCompare(b.color);
                }
                return 0; // Maintain relative order for same type (e.g., multiple wilds)
            });
        }

        // The local player's hand in the order they chose. Only what they see: the saved hand keeps its order.
        shownHand(hand) {
            if (this.handOrder === 'drawn') return hand;
            const sorted = this.sortCardsForDisplay(hand);
            if (this.handOrder === 'number') return sorted;
            const colors = ['red', 'blue', 'green', 'yellow'];
            const rank = c => c.type === 'number' ? colors.indexOf(c.color) : c.type === 'skip' ? 4 : 5;
            return sorted.sort((a, b) => rank(a) - rank(b)); // (numbers stay in order within each colour)
        }

        // CLAIM HOST: the space owner and admins can always claim. Anyone else can claim when the host
        // has left; or, once HOST_CLAIM_COOLDOWN_MS has passed since the last host change, when they're
        // playing and the host isn't. (A host who sits out while others play also hands over on their
        // own after HOST_AWAY_MS; see hostFor.)
        // The host button: CLAIM HOST for others; for the host, GIVE UP HOST opens the host role so
        // anyone can take it at once (no cooldown), and KEEP HOST closes it again. The host keeps
        // running the game until someone takes over, so nothing stalls.
        // The saved host, not just the client hostFor elects: a newly elected client hasn't taken over
        // the role (or its open/closed setting) until it has saved itself as host.
        isSavedHost() {
            const state = this.gameState || {};
            return !!scene.localUser && state.currentHostUid !== undefined && state.currentHostUid !== null &&
                String(state.currentHostUid) === String(scene.localUser.uid);
        }
        onHostButton(button) {
            const state = this.gameState || {};
            if (this.isSavedHost()) {
                this.setHostOpen(!state.hostOpen);
            } else if (state.hostOpen || this.mayClaimHost(button)) {
                this.takeHost();
            }
            this.updateHostButton(button);
        }
        updateHostButton(button) {
            if (!button || this.culled || Date.now() < (this._hostBtnMsgUntil || 0)) return;
            const open = !!(this.gameState && this.gameState.hostOpen);
            const text = this.isSavedHost() ? (open ? "KEEP HOST" : "GIVE UP HOST") : (open ? "TAKE HOST" : "CLAIM HOST");
            if (button.text !== text) button.text = text;
        }
        takeHost() {
            this.updateState({ currentHostUid: scene.localUser.uid, ...netField('hostSince'), hostOpen: false, hostStaff: localIsStaff() ? String(scene.localUser.uid) : null });
        }
        setHostOpen(open) {
            this.updateState({ hostOpen: open });
        }

        mayClaimHost(button) {
            const users = scene.users || {};
            const state = this.gameState || {};
            const host = state.currentHostUid;
            const me = scene.localUser && String(scene.localUser.uid);
            if (isStaff(me) || !host || !users[host] || state.hostOpen) return true;
            const players = state.players || {};
            let reason = null;
            if (this.hostChangeAge(state, host) < HOST_CLAIM_COOLDOWN_MS) reason = "HOST JUST CHANGED";
            else if (players[host]) reason = "HOST IS PLAYING";
            else if (!players[me]) reason = "JOIN FIRST";
            if (!reason) return true;
            if (button) {
                button.text = reason;
                this._hostBtnMsgUntil = Date.now() + 2000;
                setTimeout(() => this.updateHostButton(button), 2100);
            }
            return false;
        }

        // How long ago the host changed: by internet time when hostSince was saved as one, else on this device's
        // clock from when this device saw the change (hostFor notes it every tick), as players' clocks can
        // disagree. States saved before hostSince existed fall back to when this client saw the host.
        hostChangeAge(state, host) {
            if (!state.hostSince) return this._hostWatch && this._hostWatch.uid === host ? steadyNow() - this._hostWatch.since : Infinity;
            const seen = savedAge(state, 'hostSince', `host:${host}`);
            // Saved as internet time: every device counts the same age, so it needs no fallback.
            if (netSaved(state, 'hostSince')) return seen;
            // Else from when this device first saw it (on the steady clock), also for the tenure already there when
            // this device loaded: the writer's clock can't be compared with this one.
            return seen;
        }

        isHost() {
            if (!scene || !scene.localUser) return false;
            return hostFor(this) === scene.localUser.uid;
        }

        onSpaceStateChanged(e) {
            if (e.detail.changes.some(c => c.property === this.stateKey)) {
                this.sync();
            }
        }

        onSpaceUserLeft(e) {
            if (!this.isHost()) return; // only the host saves it, so players don't overwrite each other
            const userId = e.detail.uid;
            if (this.gameState && this.gameState.players[userId]) {
                const player = this.gameState.players[userId];
                player.isDisconnected = true;
                setNetTime(player, 'disconnectTime');
                this.updateState({ players: this.gameState.players });
            }
            // Someone waiting for the next game left: free their place in the queue.
            const queue = (this.gameState && this.gameState.queue) || [];
            if (queue.some(q => q.id === userId)) this.updateState({ queue: queue.filter(q => q.id !== userId) });
        }

        sync() {
            if (!scene || !scene.spaceState) return;
            const newGameStateRaw = scene.spaceState.public[this.stateKey];
            let newGameState;
            try {
                newGameState = newGameStateRaw ? JSON.parse(newGameStateRaw) : null;
            } catch (error) {
                this.log("Error parsing game state:", error);
                if (this.gameState) return; // carry on with the last good one
                newGameState = null; // nothing to carry on with: an empty table, which the next action saves
            }
            if (newGameState) {
                for (const p of [...Object.values(newGameState.players || {}), ...(newGameState.queue || [])]) if (p) p.name = cleanName(p.name);
            }
            // The host tenure in the first state this device reads (none, if it has no host): only that
            // one predates this device, so only it may use the writer's clock (see hostChangeAge).
            if (this._initialHostSince === undefined) this._initialHostSince = (newGameState && newGameState.currentHostUid && newGameState.hostSince) ? `${newGameState.currentHostUid}|${newGameState.hostSince}` : null;

            if (!newGameState) {
                if (!this.gameState) {
                    this.gameState = this.getDefaultState();
                } else {
                    this.gameState = this.getDefaultState();
                }
                this.playersInitiallyLoaded = {};
                this.firstSyncDone = false;
            } else {
                const oldSound = this.gameState ? this.gameState.lastSound : null;
                if (newGameState.lastSound && (!oldSound || newGameState.lastSound.ts !== oldSound.ts)) {
                    // Not the last sound from before we arrived: that comes with the first state we read, soon
                    // after loading. (Not told by the time on it: that is the other player's clock.)
                    if (this.firstSyncDone || (this.readyTime && steadyNow() - this.readyTime > 5000)) this.playSoundOnce(newGameState.lastSound);
                }

                if (JSON.stringify(this.gameState) !== JSON.stringify(newGameState)) {
                    this.gameState = newGameState;
                    if (!this.firstSyncDone) {
                        this.playersInitiallyLoaded = {};
                        for (const playerId in this.gameState.players) {
                            this.playersInitiallyLoaded[playerId] = this.gameState.players[playerId].isDisconnected;
                        }
                        this.firstSyncDone = true;
                    }
                }
            }
            this.noteTimers();
            this.noticeTurn();
            this.updateUI();
        }

        noteTimers() {
            // Start every timer's age on this device's clock as soon as it arrives (not only once a
            // display or the host looks at it), so a player who becomes host keeps the ages seen so far.
            const g = this.gameState;
            if (g && g.turnStartTime) ageOf(g.turnStartTime, `turn:${g.turnNo || 0}`);
            if (g && g.allLeftSince) ageOf(g.allLeftSince, `left:${g.gameNo || 0}`);
            if (g && g.pauseStart) ageOf(g.pauseStart, `pause:${g.handNo || 0}`);
            for (const p of Object.values((g && g.players) || {})) if (p.disconnectTime) ageOf(p.disconnectTime, `gone:${p.id}`);
        }

        getDefaultState() {
            return {
                players: {},
                deck: [],
                discardPile: [],
                currentPlayerId: null,
                gameStarted: false,
                winner: null,
                queue: [], // people waiting to sit down at the next game: [{ id, name }]
                lastAction: null,
                currentHostUid: null,
                turnStartTime: null,
                turnDuration: TURN_DURATION,
                lastSound: null,
                gameVariation: GAME_VARIATIONS.STANDARD,
                turnState: TURN_STATE.AWAITING_DRAW,
                skipTargetSelected: null
            };
        }

        async updateState(patch) {
            if (!this.gameState) return;
            Object.assign(this.gameState, patch);
            if (this.gameState._triggerSound) {
                this.gameState.lastSound = { file: this.gameState._triggerSound, ts: Date.now() };
                delete this.gameState._triggerSound;
                this.playSoundOnce(this.gameState.lastSound);
            }
            scene.SetPublicSpaceProps({ [this.stateKey]: JSON.stringify(this.gameState) });
            // Not sync(): the room's copy is still the old one until our write comes back, so that put the
            // host back a step for a moment and played the previous sound again.
            this.noteTimers();
            this.noticeTurn();
            this.updateUI();
        }

        async sendAction(action, data = {}, senderUid = null) {
            const localUser = scene.localUser;
            if (!localUser || !scene.spaceState) return;

            let currentSpaceStateRaw = scene.spaceState.public[this.stateKey];
            let currentSpaceState;
            try {
                currentSpaceState = currentSpaceStateRaw ? JSON.parse(currentSpaceStateRaw) : this.getDefaultState();
            } catch (error) {
                currentSpaceState = this.getDefaultState();
            }

            // One id for the action and all its retries: a retry finding it in the state (the write did land,
            // it just showed up late) applies nothing again.
            if (data._actionId && (currentSpaceState.recentActionIds || []).includes(data._actionId)) return;
            // A turn action is for the turn it was pressed in: a retry finding a later turn or hand (even the
            // same player's next turn) does nothing. turnNo stays the same through a turn's draw.
            // Join/leave: only the latest one pressed here is retried (a retry of an older one would undo it).
            if (action === "join-game" || action === "leave-game") {
                if (data._intent === undefined) data = { ...data, _intent: (this._intentSeq = (this._intentSeq || 0) + 1) };
                else if (data._intent !== this._intentSeq) return;
            }
            // JOIN is for the next game to start after it was pressed: retried during the game on then and the lobby
            // after it (ending a game doesn't count up gameNo), but not once a later game has started, also after
            // that one has ended (it would join the one after).
            if (action === "join-game") {
                const no = currentSpaceState.gameNo || 0;
                if (data._game === undefined) data = { ...data, _game: no };
                else if (no > data._game) return;
            }
            // START: a retry only while the game it was meant to start hasn't started (gameNo counts starts).
            if (action === "start-game") {
                const gen = currentSpaceState.gameNo || 0;
                if (data._gen === undefined) data = { ...data, _gen: gen };
                else if (data._gen !== gen) return;
            }
            if (["draw-deck", "draw-discard", "discard", "hit", "lay-down-round"].includes(action)) {
                if (!currentSpaceState.gameStarted || currentSpaceState.winner) return; // no game on (or it has ended): nothing to play
                if (this.pauseLeft(currentSpaceState) !== null) return; // the last hand's result is still showing
                const turn = `${currentSpaceState.currentPlayerId}|${currentSpaceState.turnNo}`;
                if (data._turn === undefined) data = { ...data, _turn: turn };
                else if (data._turn !== turn) return;
            }

            let newState = JSON.parse(JSON.stringify(currentSpaceState));
            const updated = this.applyGameLogic(newState, action, senderUid || localUser.uid, cleanName(localUser.name), data);

            if (updated) {
                if (updated._triggerSound) {
                    updated.lastSound = { file: updated._triggerSound, ts: Date.now() };
                    delete updated._triggerSound;
                }
                // The last few actions' ids stay in the state, so we can tell whether ours landed even
                // after someone else acted. Everyone writes the whole state, so two writes at the
                // same moment can lose one; if ours was lost, apply it again to the newer state.
                const actionId = data._actionId || Math.random().toString(36).slice(2, 9);
                updated.recentActionIds = [...(updated.recentActionIds || []).slice(-9), actionId];
                await scene.SetPublicSpaceProps({ [this.stateKey]: JSON.stringify(updated) });
                this.sync();
                const attempt = (data && data._attempt) || 0;
                if (attempt < 4) {
                    await new Promise(r => setTimeout(r, 400));
                    const now = scene.spaceState.public[this.stateKey] || '';
                    if (!now.includes(`"${actionId}"`)) {
                        this.log(`Action ${action} was overwritten, sending again (attempt ${attempt + 1})`);
                        await new Promise(r => setTimeout(r, 100 + Math.random() * 300));
                        return this.sendAction(action, { ...data, _attempt: attempt + 1, _actionId: actionId }, senderUid);
                    }
                }
            }
        }

        applyGameLogic(state, action, userId, userName, data) {
            if (!state.players || state.currentHostUid === undefined) {
                state = this.getDefaultState();
            }
            const player = state.players[userId];

            switch (action) {
                case "set-ai-level":
                    // rev: the choice's number; a late retry of an older choice doesn't undo a newer one.
                    if (this.isHost() && ['easy', 'hard'].includes(data.level) && !(data.rev <= (state.aiLevelRev || 0))) {
                        state.aiLevel = data.level;
                        if (data.rev) state.aiLevelRev = data.rev;
                    } else return null; // refused (not the host, or an older choice than one saved): nothing written
                    break;
                case "add-ai":
                    // The id is chosen once per press, so a retry of a write that did land adds no second AI.
                    const newId = (data && typeof data.id === 'string' && isAIId(data.id)) ? data.id : AI_PREFIX + Math.random().toString(36).slice(2, 8);
                    // People waiting in the queue come first: those here sit down now, the others keep their place.
                    if (this.isHost() && !state.gameStarted && state.queue && state.queue.length) this.seatQueue(state);
                    // aiAdded: ids already added (kept for the last few), so a late retry of an add whose AI
                    // has since been removed doesn't bring it back.
                    if (this.isHost() && !state.players[newId] && !(state.aiAdded || []).includes(newId) && (!state.gameStarted || state.winner) && Object.keys(state.players).length + (state.queue || []).length < MAX_PLAYERS) {
                        state.aiAdded = [...(state.aiAdded || []).slice(-9), newId];
                        const taken = new Set(Object.values(state.players).map(p => p.name));
                        let n = 1;
                        while (taken.has(`AI ${n}`)) n++;
                        const usedPositions = Object.values(state.players).map(p => p.position);
                        let pos = 0;
                        while (usedPositions.includes(pos)) pos++;
                        const id = newId;
                        state.players[id] = {
                            id, name: `AI ${n}`, ai: true, hand: [], score: 0, position: pos,
                            currentRound: 1, completedRoundThisHand: false, laidDownCards: [], skipped: false
                        };
                        this.triggerSound(state, "join");
                    } else return null; // refused, or already added (a retry of a write that landed): nothing written
                    break;
                case "remove-ai": {
                    // The AI named when the button was pressed; nothing if it has already gone (a retry
                    // after the first write landed).
                    const target = data && data.target;
                    if (this.isHost() && target && isAIId(target) && state.players[target]) {
                        state = this.applyGameLogic(state, "timeout-player", target, "Host", { timedOutPlayerId: target, playSound: true, remove: true }) || state;
                    } else return null; // refused, or that AI has already gone: nothing written
                    break;
                }
                case "join-game": {
                    let joined = false; // nothing changes (no place, or already in): the request is refused, nothing written
                    // An AI is playing their hand: they take it back, as it is now.
                    const standIn = !player && state.gameStarted && this.standInOf(state, userId);
                    if (standIn) {
                        this.replacePlayer(state, standIn.id, { id: userId, name: userName });
                        state.queue = (state.queue || []).filter(q => q.id !== userId);
                        this.triggerSound(state, "join");
                        break;
                    }
                    // (an AI playing for someone who left goes last: they may come back, but the seat is taken when no other is left)
                    const aiSeats = Object.keys(state.players).filter(isAIId);
                    const aiSeat = aiSeats.find(id => !state.players[id].standInFor) || aiSeats[0];
                    const others = (state.queue || []).filter(q => q.id !== userId).length;
                    if (!player && aiSeat && Object.keys(state.players).length + (state.gameStarted ? others : 0) >= MAX_PLAYERS) {
                        // Table full (counting those queued for the next game): take over an AI's seat, with its hand, round and laid-down cards.
                        // Whoever has been waiting in the queue longest gets the seat, and this player queues.
                        let taker = { id: userId, name: userName };
                        const waiting = (state.queue || []).find(q => scene.users[q.id]);
                        if (waiting) {
                            state.queue = state.queue.filter(q => q !== waiting);
                            if (waiting.id !== userId) state.queue = [...state.queue.filter(q => q.id !== userId), taker];
                            taker = waiting;
                        }
                        this.replacePlayer(state, aiSeat, taker);
                        this.triggerSound(state, "join");
                        break;
                    }
                    if (!player && state.gameStarted) {
                        // A game is being played: wait in the queue and sit down when it ends.
                        if (!state.queue) state.queue = [];
                        const queued = state.queue.some(q => q.id === userId);
                        if (!queued && Object.keys(state.players).length + state.queue.length < MAX_PLAYERS) {
                            state.queue.push({ id: userId, name: userName });
                            this.triggerSound(state, "join");
                            joined = true;
                        }
                    }
                    if (!player && !state.gameStarted) {
                        // The queue sits down first (we too, if we're in it); a place kept for someone queued who
                        // isn't in the user list yet stays theirs.
                        if (state.queue && state.queue.length) this.seatQueue(state);
                        if (state.players[userId]) { this.triggerSound(state, "join"); joined = true; }
                        let availablePos = 0;
                        const usedPositions = Object.values(state.players).map(p => p.position);
                        while (usedPositions.includes(availablePos)) availablePos++;
                        const kept = (state.queue || []).filter(q => q.id !== userId).length;

                        if (!joined && availablePos < MAX_PLAYERS && Object.keys(state.players).length + kept < MAX_PLAYERS) {
                            state.players[userId] = {
                                id: userId, name: userName, hand: [], score: 0, position: availablePos,
                                currentRound: 1, completedRoundThisHand: false, laidDownCards: [], skipped: false
                            };
                            this.triggerSound(state, "join");
                            joined = true;
                        }
                    }
                    if (!joined) return null;
                    break;
                }
                case "leave-game":
                    if (!player && !(state.queue || []).some(q => q.id === userId)) return null; // not at the table or queued
                    if (state.queue) state.queue = state.queue.filter(q => q.id !== userId);
                    if (player && state.gameStarted && !state.winner) {
                        this.addStandIn(state, userId, "left");
                        this.triggerSound(state, "leave");
                    } else if (player) {
                        // Their cards go under the discard pile, so they stay in the game.
                        // With no discard showing, they go to the bottom of the deck instead: one of them would
                        // otherwise become the card on show.
                        // The round they laid down goes with them: those cards are nobody's now either.
                        const theirs = [...(player.hand || []), ...(player.laidDownCards || []).flat()];
                        if (state.discardPile.length) state.discardPile.unshift(...theirs);
                        else state.deck.push(...theirs);
                        
                        delete state.players[userId];
                        
                        if (data.playSound !== false) this.triggerSound(state, "leave");
                    }
                    break;
                case "start-game":
                    // Those waiting in the queue who are here sit down first, so they are dealt in.
                    if (this.isHost() && (!state.gameStarted || state.winner) && state.queue && state.queue.length) this.seatQueue(state);
                    if (this.isHost() && (!state.gameStarted || state.winner) && Object.keys(state.players).length >= 2) {
                        state = this.initializeNewGame(state);
                        state.gameNo = (state.gameNo || 0) + 1;
                        this.triggerSound(state, "start");
                    } else return null; // refused (not the host, a game on, too few players): nothing written
                    break;
                case "next-hand":
                    // The host skips the rest of the pause. hand: the one it was pressed after, so a retry can't skip a later pause.
                    if (this.isHost() && this.pauseLeft(state) !== null && data.hand === state.handNo) {
                        this.endPause(state);
                    } else return null;
                    break;
                case "draw-deck":
                    if (player && state.currentPlayerId === userId && state.turnState === TURN_STATE.AWAITING_DRAW) {
                        // Nothing left in the deck, or under the discard: they take the discard instead. With no
                        // card to take there either, the turn goes on without one, so the game can't get stuck.
                        if (!this.deckHasCards(state) && this.canTakeDiscard(state)) return null;
                        this.drawCardsForPlayer(state, userId, 1);
                        state.turnState = TURN_STATE.AWAITING_PLAY_OR_DISCARD;
                        setNetTime(state, 'turnStartTime');
                        this.triggerSound(state, "draw_card");
                    } else return null; // not their turn to draw
                    break;
                case "draw-discard":
                    if (player && state.currentPlayerId === userId && state.turnState === TURN_STATE.AWAITING_DRAW) {
                        const topDiscard = state.discardPile[state.discardPile.length - 1];
                        if (topDiscard && topDiscard.type !== "skip") {
                            player.hand.push(state.discardPile.pop());
                            state.turnState = TURN_STATE.AWAITING_PLAY_OR_DISCARD;
                            setNetTime(state, 'turnStartTime');
                            this.triggerSound(state, "draw_card");
                        } else return null;
                    } else return null; // not their turn to draw
                    break;
                case "lay-down-round":
                    if (player && state.currentPlayerId === userId && state.turnState === TURN_STATE.AWAITING_PLAY_OR_DISCARD && !player.completedRoundThisHand) {
                        const selectedCards = player.hand.filter(c => data.cardIds.includes(c.id));
                        const validGroups = this.findValidRoundCombination(selectedCards, player.currentRound);
                        const cardsUsed = validGroups ? validGroups.flat().length : 0;
                        if (validGroups && cardsUsed === selectedCards.length) {
                            player.hand = player.hand.filter(c => !data.cardIds.includes(c.id));
                            player.completedRoundThisHand = true;
                            player.laidDownCards = validGroups;
                            this.triggerSound(state, "meld");
                            this.checkHandEmpty(state, player);
                        } else {
                            this.log("Invalid round lay down");
                            return null;
                        }
                    } else return null;
                    break;
                case "hit":
                    if (player && state.currentPlayerId === userId && state.turnState === TURN_STATE.AWAITING_PLAY_OR_DISCARD && player.completedRoundThisHand) {
                        const cardToHit = player.hand.find(c => c.id === data.cardId);
                        const targetPlayer = state.players[data.targetPlayerId];
                        if (cardToHit && targetPlayer && targetPlayer.completedRoundThisHand) {
                            // Find which group in targetPlayer.laidDownCards it can hit
                            // Simplified for now: just attempt to hit. Needs real validation.
                            if (this.validateHit(cardToHit, targetPlayer.laidDownCards, data.targetGroupIndex, targetPlayer.currentRound)) {
                                player.hand = player.hand.filter(c => c.id !== data.cardId);
                                targetPlayer.laidDownCards[data.targetGroupIndex].push(cardToHit);
                                this.triggerSound(state, "play_card");
                                this.checkHandEmpty(state, player);
                            } else return null; // (a refused HIT isn't tried again on a later state)
                        } else return null;
                    } else return null;
                    break;
                case "discard":
                    if (player && state.currentPlayerId === userId && state.turnState === TURN_STATE.AWAITING_PLAY_OR_DISCARD) {
                        const cardToDiscard = player.hand.find(c => c.id === data.cardId);
                        // A SKIP aimed at someone no longer at the table (say an AI whose seat was taken): keep the card.
                        if (cardToDiscard && cardToDiscard.type === "skip" && data.targetId && !state.players[data.targetId]) return null;
                        if (cardToDiscard) {
                            player.hand = player.hand.filter(c => c.id !== data.cardId);
                            state.discardPile.push(cardToDiscard);
                            this.triggerSound(state, "play_card");
                            
                            if (cardToDiscard.type === "skip" && data.targetId) {
                                const targetPlayer = state.players[data.targetId];
                                if (targetPlayer) targetPlayer.skipped = true;
                            }
                            
                            if (!this.checkHandEmpty(state, player)) {
                                this.nextTurn(state);
                            }
                        } else return null;
                    } else return null;
                    break;
                case "timeout-player":
                    // A person is replaced by an AI during a game; an AI (or, between games, anyone) is removed.
                    if (state.players[data.timedOutPlayerId] && !data.remove && !isAIId(data.timedOutPlayerId) && state.gameStarted && !state.winner) {
                        this.addStandIn(state, data.timedOutPlayerId, data.why || "time");
                        if (data.playSound) this.triggerSound(state, "leave");
                    } else if (state.players[data.timedOutPlayerId]) {
                        this.log(`Player ${data.timedOutPlayerId} removed due to timeout/disconnect.`);
                        
                        const timedOutPlayer = state.players[data.timedOutPlayerId];
                        
                        // Put their hand back under the discard pile so cards aren't lost (on top, the next
                        // player could pick up one of their cards instead of the real discard)
                        // (and the round they had laid down)
                        const theirs = [...(timedOutPlayer.hand || []), ...(timedOutPlayer.laidDownCards || []).flat()];
                        if (state.discardPile.length) state.discardPile.unshift(...theirs);
                        else state.deck.push(...theirs); // nothing on show: under the deck
                        timedOutPlayer.hand = [];
                        timedOutPlayer.laidDownCards = [];

                        if (state.gameStarted && state.currentPlayerId === data.timedOutPlayerId) {
                            this.nextTurn(state, data.timedOutPlayerId);
                        }

                        // Remove from players list
                        delete state.players[data.timedOutPlayerId];

                        if (data.playSound) {
                            this.triggerSound(state, "leave");
                        }

                        const playerIds = Object.keys(state.players);
                        if (state.gameStarted) {
                            if (playerIds.length < 2) {
                                state.gameStarted = false;
                                state.pauseStart = null;
                                this.setWinner(state, playerIds.length === 1 ? playerIds[0] : null);
                                state.stopReason = `Game over: ${timedOutPlayer.name} was removed, so there weren't enough players to go on.\nIt doesn't count as a win or a loss.`;
                                if (state.winner) this.triggerSound(state, "win");
                            }
                        }
                    } else return null; // already gone
                    break;
            }

            if (!state.gameStarted) {
                state.allLeftSince = null;
                this.dropStandIns(state);
                if (state.queue && state.queue.length) this.seatQueue(state); // game over: the queue sits down
            }
            state.lastAction = { action, userId, timestamp: netNow() };
            return state;
        }

        // The AI playing for a person who left the game, or null.
        standInOf(state, uid) {
            return Object.values(state.players || {}).find(p => p.standInFor === uid) || null;
        }

        // Gives a player's seat to someone else (a person or an AI), with its hand, score, round and laid-down cards.
        replacePlayer(state, fromId, to) {
            const { ai, standInFor, why, ...seat } = state.players[fromId];
            delete state.players[fromId];
            state.players[to.id] = { ...seat, isDisconnected: false, disconnectTime: null, ...to };
            if (!isAIId(to.id)) state.allLeftSince = null; // a person is playing again
            if (state.winner === fromId) state.winner = to.id;
            if (state.currentPlayerId === fromId) {
                state.currentPlayerId = to.id;
                // Their turn starts now: the time already used isn't held against them.
                if (state.gameStarted && !state.winner) {
                    setNetTime(state, 'turnStartTime');
                    state.turnNo = (state.turnNo || 0) + 1;
                }
            }
        }

        // why: "left" (LEAVE GAME), "gone" (left the space) or "time" (ran out of time)
        // A new id each time, so a late retry of a kick can't remove a later AI playing for the same person.
        addStandIn(state, uid, why) {
            this.replacePlayer(state, uid, { id: AI_PREFIX + Math.random().toString(36).slice(2, 8), name: `${state.players[uid].name} (AI)`, ai: true, standInFor: uid, why });
            // The last person has left: the game stops ALL_LEFT_MS from now unless someone takes a seat (see driveHostLogic).
            if (Object.keys(state.players).every(isAIId)) setNetTime(state, 'allLeftSince');
        }

        // The game is over: the AIs that were playing for people who left leave the table.
        dropStandIns(state) {
            for (const p of Object.values(state.players)) if (p.standInFor) delete state.players[p.id];
        }

        // Whether DRAW (DECK) would give a card (the discards under the top one are shuffled in when it runs out).
        deckHasCards(state) {
            return state.deck.length > 0 || state.discardPile.slice(0, -1).some(c => c.type !== "skip");
        }
        canTakeDiscard(state) {
            const top = state.discardPile[state.discardPile.length - 1];
            return !!top && top.type !== "skip";
        }

        // Seats everyone in the queue who is still in the space (the game has ended).
        seatQueue(state) {
            const queue = state.queue || [];
            state.queue = [];
            for (const q of queue) {
                if (state.players[q.id]) continue;
                // Not in the user list right now (it may still be filling in): they keep their place in the
                // queue; the host takes out those who have really left (see driveHostLogic).
                if (!scene.users[q.id]) { state.queue.push(q); continue; }
                const used = Object.values(state.players).map(p => p.position);
                let pos = 0;
                while (used.includes(pos)) pos++;
                if (pos >= MAX_PLAYERS) { state.queue.push(q); continue; } // table full: still queued
                state.players[q.id] = {
                    id: q.id, name: q.name, hand: [], score: 0, position: pos,
                    currentRound: 1, completedRoundThisHand: false, laidDownCards: [], skipped: false
                };
            }
        }

        checkHandEmpty(state, player) {
            if (player.hand.length === 0) {
                this.handleEndOfHand(state, player);
                return true;
            }
            return false;
        }

        // out: the player who went out
        handleEndOfHand(state, out) {
            // What the pause (or the end of the game) shows. Kept apart from the players, whose seats can change meanwhile.
            const result = { out: out.name, rows: [] };
            // Score remaining cards
            for (const id in state.players) {
                const p = state.players[id];
                let roundScore = 0;
                p.hand.forEach(c => {
                    if (c.type === "number") {
                        if (parseInt(c.value) >= 1 && parseInt(c.value) <= 9) roundScore += 5;
                        else if (parseInt(c.value) >= 10 && parseInt(c.value) <= 12) roundScore += 10;
                    } else if (c.type === "skip") roundScore += 15;
                    else if (c.type === "wild") roundScore += 25;
                });
                p.score += roundScore;
                
                // Progress
                if (state.gameVariation === GAME_VARIATIONS.ADVANCE_ALWAYS) {
                    p.currentRound++;
                } else if (state.gameVariation === GAME_VARIATIONS.EVENS_ONLY) {
                     if (p.completedRoundThisHand) p.currentRound += 2;
                } else {
                    if (p.completedRoundThisHand) p.currentRound++;
                }
                result.rows.push({ id, name: p.name, points: roundScore, total: p.score, round: p.currentRound, done: !!p.completedRoundThisHand });
            }
            state.handResult = result;
            // The hand is over: its cards are done with (the next deal makes a new deck).
            state.deck = [];
            state.discardPile = [];
            for (const p of Object.values(state.players)) {
                p.hand = [];
                p.laidDownCards = [];
                p.completedRoundThisHand = false;
                p.skipped = false;
            }

            // Check for game winner
            let winnerId = null;
            let lowestScore = Infinity;
            for (const id in state.players) {
                if (state.players[id].currentRound > 10) {
                    if (state.players[id].score < lowestScore) {
                        lowestScore = state.players[id].score;
                        winnerId = id;
                    }
                }
            }

            if (winnerId) {
                this.setWinner(state, winnerId);
                this.countResult(state);
                state.gameStarted = false;
                this.triggerSound(state, "win");
            } else {
                // Next hand: the start moves on one seat round the table, whoever ended this one.
                const seated = Object.values(state.players).sort((a, b) => a.position - b.position);
                const last = state.handStarter === undefined ? -1 : state.handStarter;
                const starter = seated.find(p => p.position > last) || seated[0];
                state.currentPlayerId = starter.id;
                state.handStarter = starter.position;
                this.initializeNewHand(state);
                // It's dealt already but held back while the result shows. So the saved game can always go on,
                // also under a host whose older version doesn't know the pause.
                state.handResult = result;
                setNetTime(state, 'pauseStart');
                this.triggerSound(state, "pass");
            }
        }

        // The result has been shown: the first turn of the new hand starts now.
        endPause(state) {
            state.pauseStart = null;
            state.handResult = null;
            if (state.turnState === TURN_STATE.AWAITING_DRAW) setNetTime(state, 'turnStartTime');
            this.triggerSound(state, "draw_card");
        }

        // The pause between two hands: ms left, or null when there's none, it's over, or play has gone on already.
        pauseLeft(state) {
            if (!state || !state.gameStarted || !state.pauseStart || state.turnState !== TURN_STATE.AWAITING_DRAW) return null;
            const left = HAND_PAUSE_MS - savedAge(state, 'pauseStart', `pause:${state.handNo || 0}`);
            return left > 0 ? left : null;
        }

        // The last hand's result, for the central panel.
        handResultText(result) {
            const roundName = r => r > 10 ? "all rounds done" : `next: ${(ROUNDS.find(x => x.id === r) || { name: `Round ${r}` }).name}`;
            const rows = [...result.rows].sort((a, b) => b.round - a.round || a.total - b.total);
            return `<color=#ffcc00>${result.out.toUpperCase()} WENT OUT</color>\n\n` + rows.map(r =>
                `<color=#FFFFFF>[${r.name.toUpperCase()}]</color> +${r.points} points (total ${r.total})\n     ` +
                `<color=${r.done ? '#4CAF50' : '#ff8a80'}>${r.done ? "Round completed" : "Round not completed"}</color>, ${roundName(r.round)}`).join("\n");
        }

        initializeNewGame(state) {
            state.gameStarted = true;
            state.stopReason = null; // a game is on: the last stop's reason is no longer news
            this.setWinner(state, null);
            state.turnStartTime = null;
            state.turnDuration = TURN_DURATION;

            const playerIds = Object.keys(state.players);
            playerIds.forEach(id => {
                state.players[id].score = 0;
                state.players[id].currentRound = (state.gameVariation === GAME_VARIATIONS.EVENS_ONLY) ? 2 : 1;
            });

            state.currentPlayerId = playerIds[0]; // (before the deal: a SKIP turned up skips this player)
            state.handStarter = state.players[playerIds[0]].position; // the seat that started this hand
            this.initializeNewHand(state);
            return state;
        }

        initializeNewHand(state) {
            state.deck = this.createRummy10Deck();
            this.shuffleDeck(state.deck);
            state.discardPile = [];
            state.turnState = TURN_STATE.AWAITING_DRAW;
            state.pauseStart = null;
            state.handResult = null;

            const playerIds = Object.keys(state.players);
            playerIds.forEach(id => {
                state.players[id].hand = [];
                state.players[id].completedRoundThisHand = false;
                state.players[id].laidDownCards = [];
                state.players[id].skipped = false;
                this.drawCardsForPlayer(state, id, 10);
            });

            // Start discard pile
            let firstCard = state.deck.shift();
            state.discardPile.push(firstCard);
            // A SKIP turned up skips the player who would start: the turn goes on to the next one.
            // (It used to mark the first player in the list, who might be someone else and still started.)
            if (firstCard.type === "skip" && state.players[state.currentPlayerId]) this.nextTurn(state);
            setNetTime(state, 'turnStartTime');
            state.turnNo = (state.turnNo || 0) + 1; // a new hand is a new turn
            state.handNo = (state.handNo || 0) + 1; // the card ids are used again: see updateUI
        }

        createRummy10Deck() {
            const colors = ["red", "green", "blue", "yellow"];
            let deck = [];
            let cardIdCounter = 0;

            colors.forEach(color => {
                for (let i = 0; i < 2; i++) {
                    for (let val = 1; val <= 12; val++) {
                        deck.push({ id: cardIdCounter++, color, value: val.toString(), type: "number" });
                    }
                }
            });

            for (let i = 0; i < 4; i++) deck.push({ id: cardIdCounter++, color: "black", value: "skip", type: "skip" });
            for (let i = 0; i < 8; i++) deck.push({ id: cardIdCounter++, color: "black", value: "wild", type: "wild" });
            
            return deck;
        }

        shuffleDeck(deck) {
            for (let i = deck.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [deck[i], deck[j]] = [deck[j], deck[i]];
            }
        }

        drawCardsForPlayer(state, playerId, count) {
            const player = state.players[playerId];
            if (!player) return;
            for (let i = 0; i < count; i++) {
                if (state.deck.length === 0) {
                    const currentTopCard = state.discardPile.pop();
                    state.deck = state.discardPile.filter(c => c.type !== "skip"); // Skips shouldn't be reshuffled into deck
                    this.shuffleDeck(state.deck);
                    state.discardPile = currentTopCard ? [currentTopCard] : []; // (none if the last one was just taken)
                    if (state.deck.length === 0) break;
                }
                player.hand.push(state.deck.shift());
            }
        }

        // exclude: a player who is leaving (the turn passes on from their seat, never to them).
        nextTurn(state, exclude = null) {
            // Sort by seating position so turns follow the physical circle
            const playerIds = Object.values(state.players)
                .sort((a, b) => a.position - b.position)
                .map(p => p.id);
                
            if (playerIds.length === 0) return;

            let currentIndex = playerIds.indexOf(state.currentPlayerId);
            let loops = 0;
            do {
                currentIndex = (currentIndex + 1) % playerIds.length;
                loops++;
                if (loops > playerIds.length * 2) break; // Safety (a second pass, as the first clears skips)
                if (playerIds[currentIndex] === exclude) continue;
                
                if (state.players[playerIds[currentIndex]].skipped) {
                    // Clear the skipped flag so they get their NEXT turn, but skip them this time.
                    state.players[playerIds[currentIndex]].skipped = false;
                    continue;
                } else {
                    break;
                }
            } while (true);
            
            state.currentPlayerId = playerIds[currentIndex];
            state.turnState = TURN_STATE.AWAITING_DRAW;
            setNetTime(state, 'turnStartTime');
            state.turnNo = (state.turnNo || 0) + 1;
        }

        // --- VALIDATION LOGIC ---

        // The winner's name is saved with them, so the result still shows after the player (say an AI)
        // is removed or someone takes over their seat.
        setWinner(state, id) {
            state.winner = id || null;
            state.winnerName = id && state.players[id] ? state.players[id].name : null;
        }

        // Adds a finished game to the wins and losses. Only games played to the end of Round 10 count, not ones that
        // end because a player was removed (or the host could win by kicking the AIs). They're part of the saved game, so they go when the space
        // state does (24 hours after its last change). AIs aren't counted, nor is a person an AI was playing for.
        countResult(state) {
            const board = state.board || {};
            const now = Object.values(state.players).filter(p => !isAIId(p.id));
            for (const p of now) {
                const { w = 0, l = 0 } = board[p.id] || {};
                board[p.id] = { n: p.name.slice(0, 24), w: w + (p.id === state.winner ? 1 : 0), l: l + (p.id === state.winner ? 0 : 1) };
            }
            // Full: those with the fewest games make room, though not for someone who has just played.
            const extra = Object.keys(board).filter(id => !now.some(p => p.id === id)).sort((a, b) => (board[a].w + board[a].l) - (board[b].w + board[b].l));
            while (Object.keys(board).length > BOARD_SIZE && extra.length) delete board[extra.shift()];
            state.board = board;
        }

        boardText(board) {
            const rows = Object.values(board || {}).sort((a, b) => b.w - a.w || a.l - b.l);
            if (!rows.length) return "";
            return `<color=#ffcc00>WINS AND LOSSES (games played to the end)</color>\n` + rows.map((r, i) => `${i + 1}. ${r.n}: ${r.w} won, ${r.l} lost`).join("\n");
        }

        validateHit(card, targetGroups, groupIndex, targetRound) {
             if (card.type === "skip") return false;
             if (card.type === "wild") {
                 // A wild fits any group, but a run can't grow past 12 cards.
                 const wildReq = ROUNDS.find(p => p.id === targetRound)?.reqs?.[groupIndex];
                 const wildGroup = (targetGroups || [])[groupIndex] || [];
                 return !(wildReq && wildReq.type === 'run' && wildGroup.length >= 12);
             }

             const roundReqs = ROUNDS.find(p => p.id === targetRound)?.reqs;
             if (!roundReqs || groupIndex >= roundReqs.length) return false;
             
             const req = roundReqs[groupIndex];
             const group = targetGroups[groupIndex];
             
             if (req.type === 'set') {
                 const nat = group.find(c => c.type !== 'wild');
                 if (!nat) return true;
                 return card.value === nat.value;
             } else if (req.type === 'run') {
                 const testGroup = [...group, card];
                 if (testGroup.length > 12) return false;
                 
                 const naturals = testGroup.filter(c => c.type !== 'wild');
                 if (naturals.length === 0) return true;
                 
                 const minNat = Math.min(...naturals.map(c => parseInt(c.value)));
                 const maxNat = Math.max(...naturals.map(c => parseInt(c.value)));
                 
                 if (maxNat - minNat >= testGroup.length) return false;
                 
                 const uniqueNats = new Set(naturals.map(c => c.value));
                 if (uniqueNats.size !== naturals.length) return false;
                 
                 return true;
             } else if (req.type === 'color') {
                 const nat = group.find(c => c.type !== 'wild');
                 if (!nat) return true;
                 return card.color === nat.color;
             }
             
             return false;
        }

        // What a laid-down group is and which cards it takes, worked out with validateHit so the text always
        // matches what a HIT allows: { name: "SET OF 7", takes: "7 or WILD" }
        describeGroup(player, index) {
            const group = player.laidDownCards[index];
            const req = ROUNDS.find(r => r.id === player.currentRound)?.reqs?.[index];
            if (!req) return { name: `GROUP ${index + 1}`, takes: "" };
            const fits = card => this.validateHit(card, player.laidDownCards, index, player.currentRound);
            const natural = group.find(c => c.type === 'number');
            const takes = [];
            let name = req.type.toUpperCase();
            if (req.type === 'color') {
                name = natural ? `${natural.color.toUpperCase()} CARDS` : "ONE COLOR";
                takes.push(natural ? `any ${natural.color.toUpperCase()}` : "any color");
            } else if (!natural) {
                takes.push("any number");
            } else {
                if (req.type === 'set') name = `SET OF ${natural.value}`;
                for (let v = 1; v <= 12; v++) if (fits({ type: 'number', color: natural.color, value: String(v) })) takes.push(String(v));
            }
            if (fits({ type: 'wild' })) takes.push("WILD");
            const last = takes.pop();
            return { name, takes: !last ? "" : takes.length ? `${takes.join(", ")} or ${last}` : last };
        }

        handleHintClick() {
            const localPlayer = this.gameState.players[scene.localUser.uid];
            if (!localPlayer) return;
            
            const validCombination = this.findValidRoundCombination(localPlayer.hand, localPlayer.currentRound);
            if (validCombination) {
                this.selectedCardIds = validCombination.flat().map(c => c.id);
                this.updateUI();
            } else {
                this.showNotice("No round found. Discard a card.");
            }
        }

        // A short message on the hand panel, for 3 seconds.
        showNotice(text) {
            this.notice = { text, until: Date.now() + 3000 };
            this.updateUI();
            setTimeout(() => this.updateUI(), 3050);
        }

        findValidRoundCombination(hand, roundId) {
            const roundReqs = ROUNDS.find(p => p.id === roundId)?.reqs;
            if (!roundReqs) return null;

            let availableCards = [...hand];
            
            const solve = (cards, reqIndex, currentSelection) => {
                if (reqIndex >= roundReqs.length) return currentSelection;

                const req = roundReqs[reqIndex];
                let wilds = cards.filter(c => c.type === 'wild');
                let naturals = cards.filter(c => c.type !== 'wild' && c.type !== 'skip');

                if (req.type === 'set') {
                    const valueCounts = {};
                    naturals.forEach(c => {
                        if (!valueCounts[c.value]) valueCounts[c.value] = [];
                        valueCounts[c.value].push(c);
                    });

                    for (const val in valueCounts) {
                        const nats = valueCounts[val];
                        if (nats.length + wilds.length >= req.count) {
                            let neededNats = Math.min(nats.length, req.count);
                            let neededWilds = req.count - neededNats;
                            
                            let branchCards = [...cards];
                            let branchSelection = [...currentSelection];
                            let groupCards = [];
                            
                            for (let i = 0; i < neededNats; i++) {
                                const idx = branchCards.findIndex(c => c.id === nats[i].id);
                                groupCards.push(branchCards[idx]);
                                branchCards.splice(idx, 1);
                            }
                            let wildCount = 0;
                            for (let i = branchCards.length - 1; i >= 0 && wildCount < neededWilds; i--) {
                                if (branchCards[i].type === 'wild') {
                                    groupCards.push(branchCards[i]);
                                    branchCards.splice(i, 1);
                                    wildCount++;
                                }
                            }
                            
                            branchSelection.push(groupCards);
                            const res = solve(branchCards, reqIndex + 1, branchSelection);
                            if (res) return res;
                        }
                    }
                    // No value works with the cards left (e.g. the naturals went to an earlier group): wilds alone make a set.
                    if (wilds.length >= req.count) {
                        const groupCards = wilds.slice(0, req.count);
                        const ids = new Set(groupCards.map(c => c.id));
                        const res = solve(cards.filter(c => !ids.has(c.id)), reqIndex + 1, [...currentSelection, groupCards]);
                        if (res) return res;
                    }
                } else if (req.type === 'run') {
                    for (let startVal = 1; startVal <= 12 - req.count + 1; startVal++) {
                        let branchCards = [...cards];
                        let branchSelection = [...currentSelection];
                        let runValid = true;
                        let groupCards = [];

                        for (let val = startVal; val < startVal + req.count; val++) {
                            const natIdx = branchCards.findIndex(c => c.type !== 'wild' && c.type !== 'skip' && parseInt(c.value) === val);
                            if (natIdx > -1) {
                                groupCards.push(branchCards[natIdx]);
                                branchCards.splice(natIdx, 1);
                            } else {
                                const wildIdx = branchCards.findIndex(c => c.type === 'wild');
                                if (wildIdx > -1) {
                                    groupCards.push(branchCards[wildIdx]);
                                    branchCards.splice(wildIdx, 1);
                                } else {
                                    runValid = false;
                                    break;
                                }
                            }
                        }

                        if (runValid) {
                            branchSelection.push(groupCards);
                            const res = solve(branchCards, reqIndex + 1, branchSelection);
                            if (res) return res;
                        }
                    }
                } else if (req.type === 'color') {
                    const colorCounts = {};
                    naturals.forEach(c => {
                        if (!colorCounts[c.color]) colorCounts[c.color] = [];
                        colorCounts[c.color].push(c);
                    });

                    for (const col in colorCounts) {
                        const nats = colorCounts[col];
                        if (nats.length + wilds.length >= req.count) {
                            let neededNats = Math.min(nats.length, req.count);
                            let neededWilds = req.count - neededNats;
                            
                            let branchCards = [...cards];
                            let branchSelection = [...currentSelection];
                            let groupCards = [];
                            
                            for (let i = 0; i < neededNats; i++) {
                                const idx = branchCards.findIndex(c => c.id === nats[i].id);
                                groupCards.push(branchCards[idx]);
                                branchCards.splice(idx, 1);
                            }
                            let wildCount = 0;
                            for (let i = branchCards.length - 1; i >= 0 && wildCount < neededWilds; i--) {
                                if (branchCards[i].type === 'wild') {
                                    groupCards.push(branchCards[i]);
                                    branchCards.splice(i, 1);
                                    wildCount++;
                                }
                            }
                            
                            branchSelection.push(groupCards);
                            const res = solve(branchCards, reqIndex + 1, branchSelection);
                            if (res) return res;
                        }
                    }
                    // No colour works with the cards held (or none is held): wilds alone make a colour group.
                    if (wilds.length >= req.count) {
                        const groupCards = wilds.slice(0, req.count);
                        const ids = new Set(groupCards.map(c => c.id));
                        const res = solve(cards.filter(c => !ids.has(c.id)), reqIndex + 1, [...currentSelection, groupCards]);
                        if (res) return res;
                    }
                }
                
                return null;
            };

            return solve(availableCards, 0, []);
        }

        triggerSound(state, name) { state._triggerSound = name; }

        onCardClick(cardId) {
            if (!this.gameState || this.isConfirmationDialogOpen) return;
            const localPlayer = this.gameState.players[scene.localUser.uid];
            if (!localPlayer || !localPlayer.hand) return;
            const card = localPlayer.hand.find(c => c.id === cardId);
            if (!card) return;

            const idx = this.selectedCardIds.indexOf(card.id);
            if (idx > -1) this.selectedCardIds.splice(idx, 1);
            else this.selectedCardIds.push(card.id);
            
            this.updateUI();
        }

        // --- The HIT and SKIP lists: what the selected card can go on, or who it skips ---
        // The choices for a card as the table is now: [{ text, action, data }]
        targetChoices(kind, card) {
            const uid = scene.localUser.uid;
            const choices = [];
            for (const p of Object.values(this.gameState.players)) {
                if (kind === "skip") {
                    if (p.id !== uid && !p.skipped) choices.push({ text: `SKIP ${p.name.toUpperCase()}`, action: "discard", data: { cardId: card.id, targetId: p.id } });
                } else if (p.completedRoundThisHand) {
                    (p.laidDownCards || []).forEach((group, index) => {
                        if (this.validateHit(card, p.laidDownCards, index, p.currentRound)) {
                            choices.push({ text: `${p.id === uid ? "YOUR" : `${p.name.toUpperCase()}'S`} ${this.describeGroup(p, index).name} (takes ${this.describeGroup(p, index).takes})`, action: "hit", data: { cardId: card.id, targetPlayerId: p.id, targetGroupIndex: index } });
                        }
                    });
                }
            }
            return choices;
        }

        openTargetList(kind) {
            const localPlayer = this.gameState.players[scene.localUser.uid];
            const slice = localPlayer && this.ui.slices[localPlayer.position];
            const card = localPlayer && localPlayer.hand.find(c => c.id === this.selectedCardIds[0]);
            if (!slice || !slice.handReady || !card) return;
            const choices = this.targetChoices(kind, card);
            if (!choices.length) {
                this.closeTargetList();
                if (kind === "hit") return this.showNotice("That card doesn't fit on any round on the table.");
                // Everyone else is skipped already: it's discarded without skipping anyone.
                this.sendAction("discard", { cardId: card.id });
                this.selectedCardIds = [];
                return;
            }
            this.targetList = { kind, slice, cardId: card.id, key: JSON.stringify(choices) };
            this.isConfirmationDialogOpen = true; // the cards behind it can't be clicked
            const listName = kind + "Buttons";
            (slice[listName] || []).forEach(b => { if (b.Destroy) b.Destroy(); });
            slice[listName] = choices.map(choice => {
                const btn = slice.hPanel.CreateButton(kind === "hit" ? slice.hitOptionsGrid : slice.skipOptionsGrid);
                btn.Async().then(() => {
                    btn.text = choice.text;
                    btn.SetStyles({
                        backgroundColor: kind === "hit" ? '#FF9800' : '#F44336', color: 'white', paddingTop: '15px', paddingBottom: '15px', paddingLeft: '30px', paddingRight: '30px',
                        borderRadius: '12px', fontSize: '24px', marginTop: '10px', marginRight: '10px', marginBottom: '10px', marginLeft: '10px', borderWidth: '0px'
                    });
                    btn.OnClick(() => {
                        if (!this.targetList) return; // already chosen
                        this.sendAction(choice.action, choice.data);
                        this.selectedCardIds = [];
                        this.closeTargetList();
                        this.updateUI();
                    });
                });
                return btn;
            });
            (kind === "hit" ? slice.hitModal : slice.skipModal).SetStyles({ display: 'flex' });
        }

        closeTargetList() {
            const open = this.targetList;
            this.targetList = null;
            this.isConfirmationDialogOpen = false;
            if (open && open.slice.handReady) (open.kind === "hit" ? open.slice.hitModal : open.slice.skipModal).SetStyles({ display: 'none' });
        }

        // After any change to the table: closes the open list when the turn or the hand is over, and shows
        // the choices as they are now if they changed (say someone left).
        checkTargetList() {
            const open = this.targetList;
            if (!open) return;
            const state = this.gameState, me = state.players[scene.localUser.uid];
            const card = me && me.hand.find(c => c.id === open.cardId);
            const usable = !!card && state.gameStarted && !state.winner && state.currentPlayerId === me.id &&
                state.turnState === TURN_STATE.AWAITING_PLAY_OR_DISCARD && this.ui.slices[me.position] === open.slice;
            if (!usable) this.closeTargetList();
            else {
                const choices = this.targetChoices(open.kind, card);
                if (JSON.stringify(choices) === open.key) return;
                if (choices.length) this.openTargetList(open.kind);
                else this.closeTargetList();
            }
        }

        onTableDeleted() { this.targetList = null; this._kickOpen = false; }

        updateUI() {
            if (this.culled) return;
            this.updateHostButton(this.ui.claimHostBtn);
            if (!this.gameState || !this.gameState.players || !scene.localUser) return;
            const players = this.gameState.players;
            const localUid = scene.localUser.uid;
            const isPlaying = !!players[localUid];
            const localPlayer = players[localUid];
            const isMyTurn = this.gameState.currentPlayerId === localUid;
            const userIsHost = this.isHost();

            // Cards selected in an earlier hand: the same ids are other cards now.
            const hand = `${this.gameState.gameNo || 0}|${this.gameState.handNo || 0}`;
            if (this._selectedInHand !== hand) { this._selectedInHand = hand; this.selectedCardIds = []; this.closeTargetList(); }
            const held = (localPlayer && localPlayer.hand) || [];
            this.selectedCardIds = this.selectedCardIds.filter(id => held.some(c => c.id === id));
            this.checkTargetList();

            // The central panel says so too, on this player's own copy of it.
            const paused = this.pauseLeft(this.gameState) !== null;
            const myTurnNow = isPlaying && isMyTurn && this.gameState.gameStarted && !this.gameState.winner && !paused;
            this.ui.titleLabel.text = myTurnNow ? "YOUR TURN!" : "RUMMY 10";
            this.ui.titleLabel.SetStyles({ color: myTurnNow ? '#4CAF50' : 'white' });

            const queue = this.gameState.queue || [];
            const isQueued = queue.some(q => q.id === localUid);
            this.ui.joinBtn.SetStyles({ display: isPlaying || isQueued ? 'none' : 'flex' }); // (nobody queues while an AI has their seat)
            // No place: the table is full with no AI seat to take, or (during a game) the table and the
            // queue for the next game together are full.
            const nPlayers = Object.keys(players).length;
            const hasAISeat = Object.keys(players).some(isAIId);
            const allTaken = nPlayers + (this.gameState.gameStarted ? queue.length : 0) >= MAX_PLAYERS;
            const noPlace = allTaken && !hasAISeat;
            const myStandIn = this.gameState.gameStarted && !isPlaying ? this.standInOf(this.gameState, localUid) : null;
            const joinText = myStandIn ? "TAKE BACK YOUR SEAT" : noPlace ? "TABLE FULL"
                : (this.gameState.gameStarted && !allTaken ? "JOIN NEXT GAME" : "JOIN GAME");
            if (this.ui.joinBtn.text !== joinText) this.ui.joinBtn.text = joinText;
            this._tableFull = noPlace; // TABLE FULL can't be pressed
            this.ui.joinBtn.SetStyles({ backgroundColor: noPlace ? '#555555' : '#2196F3' });
            this.ui.leaveBtn.SetStyles({ display: isPlaying || isQueued ? 'flex' : 'none' });
            this.ui.leaveBtn.text = isQueued ? "LEAVE QUEUE" : "LEAVE GAME";
            this.ui.claimHostBtn.SetStyles({ display: 'flex' }); // CLAIM/TAKE HOST for others, GIVE UP/KEEP HOST for the host
            
            const numPlayers = Object.keys(players).length;
            const numAI = Object.keys(players).filter(isAIId).length;
            const between = !this.gameState.gameStarted || !!this.gameState.winner;
            this.ui.addAIBtn.SetStyles({ display: userIsHost && between && numPlayers < MAX_PLAYERS ? 'flex' : 'none' });
            // Between games "- AI" removes the last one added; during a game KICK AI asks which.
            this.ui.removeAIBtn.SetStyles({ display: userIsHost && numAI > 0 && between ? 'flex' : 'none' });
            this.ui.kickAIBtn.SetStyles({ display: userIsHost && numAI > 0 && !between ? 'flex' : 'none' });
            this.updateKickList(userIsHost && !between ? Object.values(players).filter(p => isAIId(p.id)) : []);
            this.ui.aiLevelBtn.text = this.gameState.aiLevel === 'easy' ? "AI: EASY" : "AI: HARD";
            this.ui.aiLevelBtn.SetStyles({ display: userIsHost && numAI > 0 ? 'flex' : 'none' });
            if (!this.gameState.gameStarted) {
                this.ui.variationBtn.SetStyles({ display: userIsHost ? 'flex' : 'none' });
                this.ui.variationBtn.text = `MODE: ${this.gameState.gameVariation}`;
                if (numPlayers < 2) {
                    this.ui.statusLabel.text = `${this.gameState.stopReason ? `${this.gameState.stopReason}\n` : ''}Waiting for players... (${numPlayers}/2 joined)`;
                    this.ui.statusLabel.SetStyles({ display: 'flex' });
                    this.ui.dealBtn.SetStyles({ display: 'none' });
                } else {
                    // Why the last game stopped, if nobody won it
                    if (this.gameState.stopReason) this.ui.statusLabel.text = this.gameState.stopReason;
                    this.ui.statusLabel.SetStyles({ display: this.gameState.stopReason ? 'flex' : 'none' });
                    this.ui.dealBtn.SetStyles({ display: userIsHost ? 'flex' : 'none' });
                }
            } else {
                this.updateGameStatus();
                this.ui.dealBtn.SetStyles({ display: 'none' });
                this.ui.variationBtn.SetStyles({ display: 'none' });
            }

            if (this.gameState.gameStarted && !paused && this.gameState.discardPile.length > 0) {
                const topCard = this.gameState.discardPile[this.gameState.discardPile.length - 1];
                this.ui.currentCard.label.text = this.getCardText(topCard);
                this.ui.currentCard.container.SetStyles({ display: 'flex', backgroundColor: this.getCardColor(topCard) });
            } else {
                this.ui.currentCard.container.SetStyles({ display: 'none' });
            }

            if (this.gameState.winner) {
                const winnerPlayer = players[this.gameState.winner];
                this.ui.winnerLabel.text = `WINNER: ${this.gameState.winnerName || winnerPlayer?.name || "???"}`;
                this.ui.winnerLabel.SetStyles({ display: 'flex' });
            } else {
                this.ui.winnerLabel.SetStyles({ display: 'none' });
            }

            // Update Table View
            if (this.ui.tableLabel) {
                let tableText = "";
                let hasLaidDown = false;
                for (const id in players) {
                    const p = players[id];
                    if (p.completedRoundThisHand && p.laidDownCards && p.laidDownCards.length > 0) {
                        hasLaidDown = true;
                        tableText += `<color=#FFFFFF>[${p.name.toUpperCase()}]</color> - Round ${p.currentRound}\n`;
                        p.laidDownCards.forEach((group, idx) => {
                            const info = this.describeGroup(p, idx);

                            // Sort the group for better display
                            const sortedGroup = this.sortCardsForDisplay(group);

                            const cardsStr = sortedGroup.map(c => {
                                if (c.type === 'wild') return `<color=#FFD700>WILD</color>`; // Gold for wildcards
                                if (c.type === 'skip') return `<color=#bababa>SKIP</color>`; // Grey for skip cards
                                const hexColor = this.getHexColor(c.color);
                                return `<color=${hexColor}>${c.value}${c.color[0].toUpperCase()}</color>`;
                            }).join(' ');
                            tableText += `  ${info.name}: ${cardsStr}\n     <color=#80deea>${info.takes ? `ADD ${info.takes}` : "FULL"}</color>\n`;
                        });
                        tableText += "\n";
                    }
                }
                if (!hasLaidDown) {
                    const result = paused || !this.gameState.gameStarted ? this.gameState.handResult : null; // between hands, and after the last one
                    const board = this.gameState.gameStarted ? "" : this.boardText(this.gameState.board); // between games
                    tableText = [result ? this.handResultText(result) : "", board].filter(Boolean).join("\n\n") || "No rounds laid down yet.";
                }
                this.ui.tableLabel.text = tableText;
            }

            this.ui.nextHandBtn.SetStyles({ display: paused && userIsHost ? 'flex' : 'none' });

            // Slices and Hand updates
            for (let i = 0; i < MAX_PLAYERS; i++) {
                const slice = this.ui.slices[i];
                if (!slice) continue;
                const playerAtPos = Object.values(players).find(p => p.position === i);

                if (!playerAtPos) {
                    slice.nameText.text = "Empty Seat";
                    slice.roundText.text = "";
                    slice.statusText.text = "";
                    slice.sRoot.SetStyles({ display: 'none' });
                    this.showHandPanel(slice, i, false);
                    if (slice.wedgeMat) slice.wedgeMat.color = new BS.Vector4(0.15, 0.15, 0.15, 1);
                    continue;
                }

                slice.sRoot.SetStyles({ display: 'flex', backgroundColor: 'rgba(20, 20, 20, 0.93)' });
                slice.nameText.text = `${playerAtPos.name}\nScore: ${playerAtPos.score || 0} | ${(playerAtPos.hand || []).length} cards`;
                
                const roundObj = ROUNDS.find(p => p.id === playerAtPos.currentRound);
                slice.roundText.text = roundObj ? roundObj.name : `Round ${playerAtPos.currentRound}`;
                
                const isLocalUser = playerAtPos.id === localUid;
                const isCurrentPlayer = !paused && this.gameState.currentPlayerId === playerAtPos.id;

                if (isCurrentPlayer) slice.wedgeMat.color = new BS.Vector4(0.2, 0.6, 1.0, 1);
                else if (isLocalUser) slice.wedgeMat.color = new BS.Vector4(0.4, 1.0, 0.4, 1);
                else slice.wedgeMat.color = new BS.Vector4(0.3, 0.3, 0.3, 1);

                if (isLocalUser) {
                    this.showHandPanel(slice, i, true);
                    if (!slice.handReady) { // still being built: updateUI runs again when it's there
                        slice.statusText.text = this.gameState.gameStarted && !this.gameState.winner && !paused ? (isMyTurn ? "YOUR TURN" : "WAITING") : "";
                        continue;
                    }
                    slice.hRoot.SetStyles({ display: 'flex', borderColor: myTurnNow ? '#4CAF50' : 'rgba(102, 102, 102, 1)' });
                    slice.nextHandBtn.SetStyles({ display: paused && userIsHost ? 'flex' : 'none' });
                    if (this.gameState.gameStarted && !this.gameState.winner && !paused) {
                        slice.statusText.text = isMyTurn ? "YOUR TURN" : "WAITING";
                        const notice = this.notice && Date.now() < this.notice.until ? this.notice.text : null;
                        // Once their round is down: which of their cards fit a group on the table.
                        const canHit = myTurnNow && this.gameState.turnState === TURN_STATE.AWAITING_PLAY_OR_DISCARD && localPlayer.completedRoundThisHand;
                        const hittable = new Set(canHit ? localPlayer.hand.filter(c => this.targetChoices("hit", c).length).map(c => c.id) : []);
                        const selectedFits = this.selectedCardIds.length === 1 && hittable.has(this.selectedCardIds[0]);
                        slice.selectionLabel.text = notice || (this.selectedCardIds.length > 0 ? `${this.selectedCardIds.length} Selected${canHit && this.selectedCardIds.length === 1 && !selectedFits ? " (fits no group)" : ""}` : "");
                        slice.selectionLabel.SetStyles({ color: notice ? '#F44336' : 'white' });

                        slice.cardUIs.forEach(cardUI => cardUI.container.SetStyles({ display: 'none' }));
                        this.shownHand(localPlayer.hand).forEach((card, idx) => {
                            const cardUI = slice.cardUIs[idx];
                            if (cardUI && card) {
                                cardUI.cardId = card.id;
                                const isSelected = this.selectedCardIds.includes(card.id);
                                cardUI.label.text = this.getCardText(card) + (hittable.has(card.id) ? "\n+ HIT" : "");
                                cardUI.container.SetStyles({
                                    display: 'flex',
                                    borderColor: isSelected ? '#4CAF50' : this.getCardColor(card),
                                    borderWidth: isSelected ? '6px' : '3px',
                                    backgroundColor: this.getCardColor(card)
                                });
                            }
                        });

                        const canDraw = isMyTurn && this.gameState.turnState === TURN_STATE.AWAITING_DRAW;
                        const canDrawDiscard = canDraw && this.canTakeDiscard(this.gameState);
                        const canDrawDeck = canDraw && (this.deckHasCards(this.gameState) || !canDrawDiscard);
                        const canPlay = isMyTurn && this.gameState.turnState === TURN_STATE.AWAITING_PLAY_OR_DISCARD;
                        
                        slice.drawDeckBtn.SetStyles({ display: canDrawDeck ? 'flex' : 'none' });
                        slice.drawDiscardBtn.SetStyles({ display: canDrawDiscard ? 'flex' : 'none' });
                        
                        slice.layDownBtn.SetStyles({ display: canPlay && !localPlayer.completedRoundThisHand && this.selectedCardIds.length > 0 ? 'flex' : 'none' });
                        slice.hintBtn.SetStyles({ display: canPlay && !localPlayer.completedRoundThisHand ? 'flex' : 'none' });
                        slice.hitBtn.SetStyles({ display: selectedFits ? 'flex' : 'none' });
                        slice.discardBtn.SetStyles({ display: canPlay && this.selectedCardIds.length === 1 ? 'flex' : 'none' });
                        
                        const currentPlayer = players[this.gameState.currentPlayerId];
                        slice.turnIndicatorBtn.text = currentPlayer ? `${currentPlayer.name.toUpperCase()}'S TURN` : "WAITING...";
                        slice.turnIndicatorBtn.SetStyles({ display: isMyTurn ? 'none' : 'flex' });
                    } else {
                        slice.statusText.text = "";
                        slice.drawDeckBtn.SetStyles({ display: 'none' });
                        slice.drawDiscardBtn.SetStyles({ display: 'none' });
                        slice.layDownBtn.SetStyles({ display: 'none' });
                        slice.hintBtn.SetStyles({ display: 'none' });
                        slice.hitBtn.SetStyles({ display: 'none' });
                        slice.discardBtn.SetStyles({ display: 'none' });
                        slice.turnIndicatorBtn.SetStyles({ display: 'none' });
                        const result = this.gameState.handResult;
                        const mine = paused && result && result.rows.find(r => r.id === localUid);
                        slice.selectionLabel.text = mine ? `${result.out} went out. You took ${mine.points} points.\nNext: ${(ROUNDS.find(r => r.id === mine.round) || {}).name || `Round ${mine.round}`}` : "";
                        slice.selectionLabel.SetStyles({ color: 'white' });
                        slice.cardUIs.forEach(cardUI => cardUI.container.SetStyles({ display: 'none' }));
                    }
                } else {
                    this.showHandPanel(slice, i, false); // other players' hands aren't shown here
                    let status = isCurrentPlayer ? "PLAYING" : "WAITING";
                    if (paused) status = "";
                    if (playerAtPos.isDisconnected) status = "DISCONNECTED";
                    if (playerAtPos.skipped) status = "SKIPPED";
                    slice.statusText.text = status;
                }
            }
        }

        // The line under the central panel's title during a game: the pause's countdown and the queue.
        updateGameStatus() {
            const lines = [];
            const left = this.pauseLeft(this.gameState);
            if (left !== null) lines.push(`Next hand in ${Math.ceil(left / 1000)}s`);
            if (scene.localUser && this.standInOf(this.gameState, scene.localUser.uid)) lines.push("An AI is playing your hand. Press TAKE BACK YOUR SEAT to carry on.");
            const queue = this.gameState.queue || [];
            if (queue.length) lines.push(`Joining next game: ${queue.map(q => q.name).join(", ")}`);
            this.ui.statusLabel.text = lines.join("\n");
            this.ui.statusLabel.SetStyles({ display: lines.length ? 'flex' : 'none' });
        }

        updateTimerDisplay() {
            if (this.culled) return;
            if (!this.gameState || !this.gameState.players || !scene.localUser) return;
            const paused = this.pauseLeft(this.gameState) !== null;
            if (paused) this.updateGameStatus();
            const players = this.gameState.players;

            for (let i = 0; i < MAX_PLAYERS; i++) {
                const slice = this.ui.slices[i];
                if (!slice) continue;
                const playerAtPos = Object.values(players).find(p => p.position === i);

                if (playerAtPos && this.gameState.gameStarted && !paused && this.gameState.currentPlayerId === playerAtPos.id && this.gameState.turnStartTime) {
                    const timeLeft = Math.max(0, Math.ceil((this.gameState.turnDuration - savedAge(this.gameState, 'turnStartTime', `turn:${this.gameState.turnNo || 0}`)) / 1000));
                    slice.timerText.text = `(${timeLeft}s)`;
                } else if (playerAtPos && playerAtPos.isDisconnected && playerAtPos.disconnectTime) {
                    const timeLeft = Math.max(0, Math.ceil((DISCONNECT_TIMEOUT_MS - savedAge(playerAtPos, 'disconnectTime', `gone:${playerAtPos.id}`)) / 1000));
                    slice.timerText.text = `(Disc: ${timeLeft}s)`;
                } else {
                    slice.timerText.text = "";
                }
            }
        }

        tick() {
            if (!this.gameState || !scene.localUser) return;
            
            this.updateTimerDisplay();
            // The pause ends by time on every device, also before (or without) the host saving that.
            const paused = this.pauseLeft(this.gameState) !== null;
            if (this._wasPaused && !paused) { this.noticeTurn(); this.updateUI(); }
            this._wasPaused = paused;

            if (this.isHost()) this.driveHostLogic();
            else this._aiStep = null; // a later turn as host starts the AI's delay afresh
        }

        driveHostLogic() {
            // We're running this, so we're the host (see hostFor). Save it if the old host left.
            const now = steadyNow();
            let stateChanged = false;
            if (this.gameState.currentHostUid !== scene.localUser.uid) {
                this.log(`Taking over as host from ${this.gameState.currentHostUid || 'nobody'}.`);
                // Saved together with anything else this tick changes: a separate write followed by a
                // re-read of the space (which may not show it yet) could put the old host back.
                this.gameState.currentHostUid = scene.localUser.uid;
                setNetTime(this.gameState, 'hostSince');
                this.gameState.hostOpen = false;
                stateChanged = true;
            }
            // hostStaff names the host it is about, so it never carries over to another host.
            const staffMark = localIsStaff() ? String(scene.localUser.uid) : null;
            if ((this.gameState.hostStaff || null) !== staffMark) { this.gameState.hostStaff = staffMark; stateChanged = true; }

            // Handle disconnected players and automatic timeouts
            for (const userId in this.gameState.players) {
                const player = this.gameState.players[userId];
                if (isAIId(userId)) continue; // AI players never disconnect
                const isPresent = !!scene.users[userId];

                if (isPresent && player.isDisconnected) {
                    this.log(`Player ${userId} reconnected.`);
                    player.isDisconnected = false;
                    player.disconnectTime = null;
                    stateChanged = true;
                } else if (!isPresent && !player.isDisconnected) {
                    this.log(`Player ${userId} detected as gone, starting grace period.`);
                    player.isDisconnected = true;
                    setNetTime(player, 'disconnectTime');
                    stateChanged = true;
                } else if (player.isDisconnected && player.disconnectTime && (savedAge(player, 'disconnectTime', `gone:${userId}`) >= DISCONNECT_TIMEOUT_MS)) {
                    this.log(`Player ${userId} grace period expired. Removing.`);
                    this.applyGameLogic(this.gameState, "timeout-player", userId, player.name, { timedOutPlayerId: userId, playSound: true, why: "gone" });
                    stateChanged = true;
                }
            }

            // Turn timer logic
            if (this.gameState.gameStarted && this.gameState.currentPlayerId && this.gameState.turnStartTime) {
                const timeElapsed = savedAge(this.gameState, 'turnStartTime', `turn:${this.gameState.turnNo || 0}`);

                if (timeElapsed >= this.gameState.turnDuration) {
                    this.log(`Player ${this.gameState.currentPlayerId} timed out!`);
                    this.applyGameLogic(this.gameState, "timeout-player", this.gameState.currentPlayerId, "System", { timedOutPlayerId: this.gameState.currentPlayerId, playSound: true });
                    stateChanged = true;
                }
            }

            // The pause after a hand is over: the next one starts.
            if (this.gameState.gameStarted && this.gameState.pauseStart && this.pauseLeft(this.gameState) === null) {
                this.endPause(this.gameState);
                stateChanged = true;
            }

            // Queue places of people who left while nobody was hosting (onSpaceUserLeft only runs on the
            // host): free them now, once the user list has had time to fill in after loading.
            const queue = this.gameState.queue || [];
            const stillHere = queue.filter(q => scene.users[q.id] || q.id === scene.localUser.uid);
            if (this.readyTime && now - this.readyTime >= HOST_GRACE_MS && stillHere.length !== queue.length) { this.gameState.queue = stillHere; stateChanged = true; }
            // No game on and someone queued is here now (they weren't in the user list when the game ended): sit them down.
            const waiting = this.gameState.queue || [];
            if (this.readyTime && now - this.readyTime >= HOST_GRACE_MS && !this.gameState.gameStarted && Object.keys(this.gameState.players || {}).length < MAX_PLAYERS && waiting.some(q => scene.users[q.id] && !this.gameState.players[q.id])) {
                this.seatQueue(this.gameState);
                stateChanged = true;
            }

            // Only AI players are left in the game and someone here is waiting to play: stop it and sit them down.
            const g = this.gameState;
            const seated = Object.keys(g.players || {});
            const onlyAI = g.gameStarted && !g.winner && seated.length > 0 && seated.every(isAIId);
            // Everyone who was playing has left: they get a while to come back, then the game stops. (Not set in a
            // game that only ever had AI players.)
            const allLeft = !!g.allLeftSince && savedAge(g, 'allLeftSince', `left:${g.gameNo || 0}`) >= ALL_LEFT_MS;
            if (onlyAI && (allLeft || (g.queue || []).some(q => scene.users[q.id]))) {
                g.gameStarted = false;
                g.pauseStart = null;
                g.currentPlayerId = null;
                g.turnStartTime = null;
                g.stopReason = allLeft ? "Game stopped: everyone who was playing left" : "Game stopped: only AI players were left";
                g.allLeftSince = null;
                this.dropStandIns(g);
                this.seatQueue(g);
                stateChanged = true;
            }

            if (this.driveAI(this.gameState)) stateChanged = true;

            if (stateChanged) {
                // We use an empty object because applyGameLogic already mutated this.gameState, 
                // and updateState stringifies the whole this.gameState object.
                this.updateState({});
            }
        }

        // How much `card` helps `hand` towards `roundId` (higher = keep it).
        aiCardValue(card, hand, roundId) {
            if (card.type === 'wild') return 100;
            if (card.type === 'skip') return -10;
            const reqs = (ROUNDS.find(r => r.id === roundId) || {}).reqs || [];
            const others = hand.filter(c => c !== card && c.id !== card.id && c.type === 'number');
            const v = parseInt(card.value, 10);
            let score = 0;
            for (const req of reqs) {
                if (req.type === 'set') score += others.filter(c => c.value === card.value).length * 10;
                if (req.type === 'color') score += others.filter(c => c.color === card.color).length * 4;
                if (req.type === 'run') {
                    if (others.some(c => c.value === card.value)) score -= 4; // a second copy is no use in a run
                    score += new Set(others.filter(c => { const d = Math.abs(parseInt(c.value, 10) - v); return d >= 1 && d < req.count; }).map(c => c.value)).size * 3;
                }
            }
            return score;
        }

        // Host: plays one step of an AI player's turn, a moment after the last. True if the state changed.
        driveAI(state) {
            if (!state.gameStarted || state.winner || this.pauseLeft(state) !== null) { this._aiStep = null; return false; }
            const aiId = state.currentPlayerId;
            const me = state.players[aiId];
            if (!isAIId(aiId) || !me) { this._aiStep = null; return false; }
            // turnStartTime makes each turn its own step, so every new turn gets its own delay.
            const key = `${aiId}|${state.turnStartTime}|${state.turnState}|${me.hand.length}|${state.discardPile.length}`;
            if (!this._aiStep || this._aiStep.key !== key) this._aiStep = { key, at: steadyNow() + 1000 + Math.random() * 1000 };
            if (steadyNow() < this._aiStep.at) return false;
            this._aiStep = null;

            const hard = state.aiLevel !== 'easy';
            const act = (action, data = {}) => !!this.applyGameLogic(state, action, aiId, me.name, data);
            const top = state.discardPile[state.discardPile.length - 1];

            if (state.turnState === TURN_STATE.AWAITING_DRAW) {
                if (top && top.type !== 'skip') {
                    let take = hard && top.type === 'wild'; // easy always draws from the deck
                    if (hard && !take && !me.completedRoundThisHand) {
                        const worst = Math.min(...me.hand.map(c => this.aiCardValue(c, me.hand, me.currentRound)));
                        take = !!this.findValidRoundCombination([...me.hand, top], me.currentRound) ||
                            this.aiCardValue(top, me.hand, me.currentRound) > worst + 5;
                    }
                    if (take) return act("draw-discard");
                }
                return act("draw-deck") || act("draw-discard");
            }
            if (state.turnState !== TURN_STATE.AWAITING_PLAY_OR_DISCARD) return false;

            // Lay down the round as soon as it can.
            if (!me.completedRoundThisHand) {
                const combo = this.findValidRoundCombination(me.hand, me.currentRound);
                if (combo) return act("lay-down-round", { cardIds: combo.flat().map(c => c.id) });
            } else if (hard || Math.random() < 0.5) {
                // Then play off cards on any laid-down group they fit (keeping one to discard). An easy AI
                // often doesn't notice that it can, but does so often enough to go out in the end.
                for (const card of me.hand) {
                    if (card.type === 'skip' || me.hand.length <= 1) continue;
                    for (const target of Object.values(state.players)) {
                        if (!target.completedRoundThisHand) continue;
                        for (let g = 0; g < (target.laidDownCards || []).length; g++) {
                            if (this.validateHit(card, target.laidDownCards, g, target.currentRound)) {
                                return act("hit", { cardId: card.id, targetPlayerId: target.id, targetGroupIndex: g });
                            }
                        }
                    }
                }
            }

            // Discard: a skip first (at whoever is closest to going out), else the least useful card.
            let card;
            const skip = me.hand.find(c => c.type === 'skip');
            if (skip && hard) card = skip;
            else if (!hard) {
                const nonWild = me.hand.filter(c => c.type !== 'wild');
                card = (nonWild.length ? nonWild : me.hand)[Math.floor(Math.random() * (nonWild.length || me.hand.length))];
            } else {
                card = me.hand.reduce((a, b) => this.aiCardValue(b, me.hand, me.currentRound) < this.aiCardValue(a, me.hand, me.currentRound) ? b : a);
            }
            const data = { cardId: card.id };
            if (card.type === 'skip') {
                const others = Object.values(state.players).filter(p => p.id !== aiId && !p.skipped);
                if (others.length) {
                    others.sort((a, b) => (b.completedRoundThisHand - a.completedRoundThisHand) || (a.hand.length - b.hand.length));
                    data.targetId = hard ? others[0].id : others[Math.floor(Math.random() * others.length)].id;
                }
            }
            return act("discard", data);
        }
    }

    const game = new Rummy10Game();
    if (window.BS) game.init();
    else window.addEventListener("bs-loaded", () => game.init());

})();