// The "Padrão" chat: reads the chat of a Twitch channel (anonymous IRC, read-only) and shows its messages.
// Opened by the app as chat.html?canal=<name>&tema=padrao (an empty channel in the Chat Multiplataforma: only YouTube,
// Kick and/or TikTok, without Twitch); it connects when the app calls
// window.oncChat.start(settings), so the settings already apply to the first message.
(function () {
    'use strict';

    const IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';
    const KEEP_ALIVE_MS = 30000;      // a PING when nothing came for this long...
    const SILENCE_LIMIT_MS = 75000;   // ...and a new connection when even the PONG doesn't come
    const RETRY_MIN_MS = 1000;
    const RETRY_MAX_MS = 30000;
    const MAX_LINES = 100;
    const MAX_LINES_SCROLLED_BACK = 1000; // while scrolled back to read, see "Scrolling"
    const LINE_BATCH_MS = 200;

    const params = new URLSearchParams(location.search);
    const channel = (params.get('canal') || '').toLowerCase();
    const darkTheme = params.get('tema') === 'padrao';
    if (darkTheme)
        document.body.classList.add('tema-padrao');

    const box = document.getElementById('chat_box');

    // From the app (PadraoChat.GetMessageSettingsJson)
    let settings = {
        fade: 0, hideBots: true, commandPrefixes: ['!'], hideGifs: false, firstTime: true, replyLines: 3, hideOtherChannels: false, playSound: false,
        twitchNotices: true, youTubeNotices: true, tiktokGifts: true, tiktokFollows: true, tiktokShares: false, tiktokSuperFans: true,
        highlightUsers: false, allowedUsersOnly: false, filterAllowAllVIPs: false, filterAllowAllMods: false,
        vips: [], blockList: [], multiplatform: false,
        // Pause: the speed when continuing (one-line messages a second; 0 = automatic) and the hotkey, for the marker
        resumeSpeed: 0, pauseHotkey: '',
        // The overlay for the live is on: each line shown and each one taken out also go to the app (see "Overlay")
        overlay: false
    };
    let started = false;
    let socket = null;
    let lastData = 0;
    let retryDelay = RETRY_MIN_MS;
    let retryTimer = null;

    function postToApp(message) {
        try {
            if (window.chrome && window.chrome.webview) window.chrome.webview.postMessage(message);
        } catch (e) { /* not in the app */ }
    }

    // --- Overlay -------------------------------------------------------------------------------------
    // With the overlay for the live on (an OBS Browser source the app serves, Overlay/ServidorDoOverlay.cs), every line
    // this page shows goes to the app as it is built, already past the filters: { t: 'line', html }. So do the lines
    // that leave ({ t: 'remove', selector }: a deleted message, a ban, a notice switched off) and a /clear
    // ({ t: 'clear' }). Only chat lines: the AutoMod card, the pause marker, the banners and the pills never go. A
    // line goes when it arrives, not when a paused chat gets to it: pausing never stops the live.
    function toOverlay(event) {
        if (settings.overlay) postToApp('onc:overlay:' + JSON.stringify(event));
    }

    // A line already sent changed (its badges or the shared chat picture arrived, a redemption got its message's id):
    // the overlay swaps it where it is. Each line has a number of this page for that (data-ov).
    let overlayLines = 0;
    function toOverlayAgain(line) {
        if (line && line.dataset.ov) toOverlay({ t: 'replace', selector: `.chat_line[data-ov="${line.dataset.ov}"]`, html: line.outerHTML });
    }

    // --- Connection ----------------------------------------------------------------------------------

    function connect() {
        clearTimeout(retryTimer);
        setState('connecting');

        const ws = new WebSocket(IRC_URL);
        socket = ws;
        lastData = Date.now();

        ws.onopen = () => {
            ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
            ws.send('PASS SCHMOOPIIE');
            ws.send('NICK justinfan' + Math.floor(10000 + Math.random() * 80000));
            ws.send('JOIN #' + channel);
        };
        ws.onmessage = (event) => {
            if (ws !== socket) return;
            lastData = Date.now();
            String(event.data).split('\r\n').forEach(line => {
                if (!line) return;
                try {
                    handleLine(parseIrc(line));
                } catch (e) {
                    console.error('[ONC] Could not handle the line: ' + line, e);
                }
            });
        };
        ws.onclose = () => {
            if (ws !== socket) return;
            socket = null;
            if (state !== 'unavailable') setState('disconnected');
            retryTimer = setTimeout(connect, retryDelay);
            retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
        };
    }

    // Twitch sends a PING every few minutes; in between, ours keep a healthy connection talking.
    // A connection that stopped answering is replaced (onclose connects again).
    setInterval(() => {
        if (!socket || socket.readyState !== WebSocket.OPEN) return;
        const silentFor = Date.now() - lastData;
        if (silentFor > SILENCE_LIMIT_MS) socket.close();
        else if (silentFor > KEEP_ALIVE_MS) socket.send('PING :olhonochat');
    }, 5000);

    // One IRC line: "@tags :prefix COMMAND params :trailing"
    function parseIrc(line) {
        const message = { tags: {}, prefix: '', command: '', params: [] };
        let rest = line;

        if (rest[0] === '@') {
            const end = rest.indexOf(' ');
            rest.slice(1, end).split(';').forEach(pair => {
                const eq = pair.indexOf('=');
                const key = eq < 0 ? pair : pair.slice(0, eq);
                message.tags[key] = eq < 0 ? '' : unescapeTag(pair.slice(eq + 1));
            });
            rest = rest.slice(end + 1);
        }
        if (rest[0] === ':') {
            const end = rest.indexOf(' ');
            message.prefix = rest.slice(1, end);
            rest = rest.slice(end + 1);
        }

        const trailing = rest.indexOf(' :');
        const head = trailing < 0 ? rest : rest.slice(0, trailing);
        const words = head.split(' ').filter(Boolean);
        message.command = words.shift() || '';
        message.params = words;
        if (trailing >= 0) message.params.push(rest.slice(trailing + 2));
        return message;
    }

    function unescapeTag(value) {
        return value.replace(/\\(.?)/g, (_, c) => ({ s: ' ', ':': ';', '\\': '\\', r: '\r', n: '\n' })[c] ?? c);
    }

    function handleLine(message) {
        switch (message.command) {
            case 'PING':
                socket.send('PONG :' + (message.params[0] || 'tmi.twitch.tv'));
                break;
            case 'ROOMSTATE':
                // Comes right after joining the channel (and again when a chat mode changes)
                retryDelay = RETRY_MIN_MS;
                setState('connected');
                if (message.tags['room-id']) loadChannelEmotes(message.tags['room-id']);
                break;
            case 'PRIVMSG':
            case 'USERNOTICE':
                if (heldMessages) heldMessages.push(message);
                else if (message.command === 'PRIVMSG') onChatMessage(message);
                else onTwitchNotice(message);
                break;
            case 'CLEARCHAT':
                // Comes in order after the held messages it may be about (see "Emotes": the first ones wait)
                if (heldMessages) {
                    heldMessages.push(message);
                    break;
                }
                // A timeout or ban takes that user's messages out; without a user, /clear empties the chat
                if (message.params[1]) deleteLines(`.chat_line[data-nick="${CSS.escape(message.params[1].toLowerCase())}"]`);
                else {
                    // Paused, the marker stays: the pause goes on with the messages that come after the /clear
                    const kept = pause === 'paused' && marker ? [marker] : [];
                    if (!kept.length) marker = null;
                    box.replaceChildren(...kept);
                    newLines.replaceChildren();
                    pauseLost = false;
                    refreshMarker();
                    toOverlay({ t: 'clear' });
                }
                break;
            case 'CLEARMSG':
                if (heldMessages) {
                    heldMessages.push(message);
                    break;
                }
                if (message.tags['target-msg-id']) deleteLines(`.chat_line[data-id="${CSS.escape(message.tags['target-msg-id'])}"]`);
                break;
            case 'NOTICE':
                if (message.tags['msg-id'] === 'msg_channel_suspended') setState('unavailable');
                break;
            case 'RECONNECT':
                // Twitch is about to restart this server: onclose connects again at once
                retryDelay = RETRY_MIN_MS;
                if (socket) socket.close();
                break;
        }
    }

    // --- Connection status ---------------------------------------------------------------------------
    // The app shows the same dot next to the channel name (onc:chat-state, see MainWindow.ChannelBar.cs)

    let state = null;
    const pill = document.createElement('div');
    pill.id = 'onc-status';
    const pillDot = document.createElement('span');
    pillDot.className = 'onc-dot';
    const pillText = document.createElement('span');
    pill.append(pillDot, pillText);
    let pillFadeTimer = null;

    const stateTexts = {
        connecting: 'Conectando ao chat de ' + channel + '…',
        connected: 'Conectado ao chat de ' + channel,
        disconnected: 'Sem conexão com o chat. Tentando de novo…',
        unavailable: 'O canal ' + channel + ' não existe ou está suspenso'
    };

    function setState(newState) {
        if (newState === state) return;
        state = newState;
        postToApp('onc:chat-state:' + (newState === 'unavailable' ? 'disconnected' : newState));
        if (settings.multiplatform) {
            setPlatformState('twitch', newState === 'unavailable' ? 'notfound' : newState === 'disconnected' ? 'failed' : newState);
            return;
        }
        showPill(newState, stateTexts[newState], newState === 'connected' ? 4000 : 0);
    }

    function showPill(className, text, fadeAfterMs) {
        if (!pill.isConnected) document.body.appendChild(pill);
        pill.className = className;
        pillText.textContent = text;
        clearTimeout(pillFadeTimer);
        if (fadeAfterMs) pillFadeTimer = setTimeout(() => pill.classList.add('faded'), fadeAfterMs);
    }

    // Chat Multiplataforma: one pill for all the chats in use, not only Twitch's. Twitch is read here; the app tells the
    // YouTube, Kick and TikTok states (oncChat.platformState). Each one is connecting, connected, waiting (YouTube
    // and TikTok: the channel isn't live), failed (no connection, trying again), notfound or off.
    const PLATFORM_NAMES = { twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick', tiktok: 'TikTok' };
    const PLATFORM_PROBLEMS = { waiting: 'esperando a live', failed: 'sem conexão', notfound: 'canal não encontrado' };
    const platformStates = {};
    let multiPillText = '';
    // The pill tells how the chats are once, after the first connection (and again when the chats in use change). After
    // that only good news brings it back: a chat that connects. A YouTube or TikTok live that isn't on yet is looked for
    // again every so often (connecting, then waiting again), and a notice repeating "esperando a live" each time only
    // bothered (user's choice, 2026-11-05); the dots of the channel strip keep telling it.
    let multiSettled = false;
    let multiUsed = '';
    const lastSettled = {};      // each platform's last state that isn't 'connecting'

    function setPlatformState(platform, newState) {
        platformStates[platform] = newState;
        showMultiPill();
    }

    function showMultiPill() {
        if (!settings.multiplatform) return;
        const used = Object.keys(PLATFORM_NAMES).filter(p => platformStates[p] && platformStates[p] !== 'off');
        if (used.join() !== multiUsed) {
            multiUsed = used.join();
            multiSettled = false;
        }
        if (!used.length) {
            pill.remove();
            multiPillText = '';
            return;
        }
        let newlyConnected = false;
        used.forEach(p => {
            if (platformStates[p] === 'connecting') return;
            if (platformStates[p] === 'connected' && lastSettled[p] !== 'connected') newlyConnected = true;
            lastSettled[p] = platformStates[p];
        });
        // Settled: quiet, unless a chat just connected. Then the others count as they last were (one looking for its
        // live again right now still counts as waiting)
        const stateOf = p => multiSettled && platformStates[p] === 'connecting' && lastSettled[p] ? lastSettled[p] : platformStates[p];
        if (multiSettled && !newlyConnected) return;

        const connected = used.filter(p => stateOf(p) === 'connected').length;
        const problems = used.filter(p => PLATFORM_PROBLEMS[stateOf(p)]);
        let className, text, fadeAfterMs;
        if (used.some(p => stateOf(p) === 'connecting')) {
            className = 'connecting';
            text = used.length === 1 ? 'Conectando ao chat…' : 'Conectando aos chats…';
            fadeAfterMs = 0;
        } else if (!problems.length) {
            className = 'connected';
            text = used.length === 1 ? 'Conectado ao chat' : `Conectado aos ${used.length} chats`;
            fadeAfterMs = 4000;
        } else {
            // Waiting for a live isn't a failure: gray; a lost or wrong channel: red. It stays a while, then the dots
            // of the channel strip keep telling it
            className = problems.some(p => stateOf(p) !== 'waiting') ? 'disconnected' : 'waiting';
            const parts = problems.map(p => PLATFORM_NAMES[p] + ': ' + PLATFORM_PROBLEMS[stateOf(p)]);
            if (connected) parts.unshift(`Conectado a ${connected} de ${used.length} chats`);
            text = parts.join(' · ');
            fadeAfterMs = 10000;
        }
        if (className !== 'connecting') multiSettled = true;
        // The same text again (a state that didn't change for the pill) doesn't show the pill again; a chat that connected
        // again does (dropped and came back: the same text as before the drop)
        if (!newlyConnected && text === multiPillText && pill.className.split(' ')[0] === className) return;
        multiPillText = text;
        showPill(className + ' multi', text, fadeAfterMs);
    }

    // --- Messages ------------------------------------------------------------------------------------

    function onChatMessage(message) {
        if (message.params[0] !== '#' + channel) return;
        const login = message.prefix.split('!')[0];
        let text = message.params[1] || '';
        const tags = message.tags;

        const sourceRoom = otherChannelRoom(tags);
        if (sourceRoom && settings.hideOtherChannels) return;

        let action = false;
        const actionMatch = /^\x01ACTION (.*)\x01$/.exec(text);
        if (actionMatch) {
            action = true;
            text = actionMatch[1];
        }
        // After taking the /me out: "/me !discord" is a command too
        const command = isCommand(text);
        if (settings.hideBots && (command || isTwitchBot(login, tags.badges))) return;

        // The text of a channel point redemption: once only, if the app already showed it (see "Redemptions")
        const name = tags['display-name'] || login;
        const reward = tags['custom-reward-id'] ? { by: name.toLowerCase(), text: text.trim() } : null;
        if (reward) {
            const shown = unpairedRewardLine(reward, true);
            if (shown) {
                shown.dataset.paired = '';
                if (tags.id) {
                    shown.dataset.id = tags.id;
                    toOverlayAgain(shown);
                }
                return;
            }
        }

        let parts = splitAtPlaces(text, [...twitchEmotePlaces(tags.emotes), ...gifPlaces(tags.gifs)]);
        const reply = replyOf(tags);
        if (reply) parts = withoutReplyMention(parts, reply);
        if (tags.bits) parts = addCheers(parts);

        showLine({
            id: tags.id,
            sourceRoom,
            login,
            name,
            color: userColor(login, tags.color),
            reward,
            action,
            bot: isTwitchBot(login, tags.badges) || /bot$/.test(login),
            command,
            // Twitch marks the first message someone ever sends in the channel ("first-msg")
            firstMessage: tags['first-msg'] === '1',
            // For "Moderation": who sent it (the bans need the user's id) and their badges
            twitchUser: tags['user-id'] ? { id: tags['user-id'], badges: tags.badges || '' } : null,
            reply,
            parts: addOtherEmotes(parts)
        }, tags.badges || '', sourceBadges(tags, sourceRoom));
    }

    // --- Replies -------------------------------------------------------------------------------------
    // A reply comes with the message it answers ("reply-parent-*" tags): who wrote it and its whole text. The line
    // shows it above the message (buildReply), as much as fits in a few lines (chat.css, .onc-reply).

    function replyOf(tags) {
        if (!tags['reply-parent-msg-id']) return null;
        const login = tags['reply-parent-user-login'] || '';
        return {
            id: tags['reply-parent-msg-id'],
            login,
            name: tags['reply-parent-display-name'] || login,
            body: tags['reply-parent-msg-body'] || ''
        };
    }

    // Twitch's site writes "@name " at the start of a reply: the line above already says who, so it goes (a reply that
    // is only "@name" keeps it)
    function withoutReplyMention(parts, reply) {
        if (typeof parts[0] !== 'string') return parts;
        const names = [reply.name, reply.login].filter(Boolean).map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        if (!names.length) return parts;
        const mention = new RegExp('^@(?:' + names.join('|') + ')\\s+', 'iu').exec(parts[0]);
        if (!mention) return parts;
        const rest = parts[0].slice(mention[0].length);
        const result = rest ? [rest, ...parts.slice(1)] : parts.slice(1);
        return result.length ? result : parts;
    }

    // "@name: text" (chat.css draws the line down to the name). The message answered still in the chat gives its text exactly as shown (Twitch emotes too);
    // otherwise its text from the tag, with the emotes of 7TV, BTTV and FFZ.
    function buildReply(reply) {
        const div = document.createElement('div');
        div.className = 'onc-reply';
        const name = document.createElement('span');
        name.className = 'onc-reply-name';
        name.textContent = '@' + reply.name;
        const text = document.createElement('span');
        text.className = 'onc-reply-text';

        const selector = `.chat_line[data-id="${CSS.escape(reply.id)}"]:not(.onc-deleted) > .message`;
        const shown = box.querySelector(selector) || newLines.querySelector(selector);
        if (shown) {
            text.append(...[...shown.childNodes].map(node => node.cloneNode(true)));
            // A copy of an emote still downloading watches for it too
            text.querySelectorAll('img.onc-loading').forEach(watchEmote);
        } else {
            appendParts(text, addOtherEmotes([reply.body]));
            linkify(text);
        }

        div.append(name, ': ', text);
        return div;
    }

    // Shared chat: the channel a message or notice came from, when it is another channel of the session
    function otherChannelRoom(tags) {
        return tags['source-room-id'] && tags['source-room-id'] !== tags['room-id'] ? tags['source-room-id'] : '';
    }

    // --- Redemptions --------------------------------------------------------------------------------
    // A channel point redemption whose reward asks for a text comes twice in the account's own channel: Twitch sends
    // the text as a chat message (tag "custom-reward-id") and the app sends it under "resgatou ..." (addAction, from
    // EventSub). It shows once, as the app's line, right under the redemption. Either can come first, so each one
    // looks for its pair among the lines of the last 30 s (same viewer, same text); a line pairs only once. Without
    // the app's lines (another channel, redemptions off) the chat message shows as always.

    const REWARD_PAIR_MS = 30000;

    // reward: { by: the viewer's name in lowercase (EventSub gives the display name), text }; appLine: look for the
    // app's line (true) or the chat message (false)
    function unpairedRewardLine(reward, appLine) {
        const since = Date.now() - REWARD_PAIR_MS;
        const selector = `.chat_line[data-reward-by="${CSS.escape(reward.by)}"]:not([data-paired])`;
        return [...box.querySelectorAll(selector), ...newLines.querySelectorAll(selector)].find(line =>
            line.dataset.reward === reward.text && line.classList.contains('onc-redemption') === appLine
            && Number(line.dataset.timestamp) >= since);
    }

    // --- Twitch notices ------------------------------------------------------------------------------
    // Subs, gifts, raids, announcements, watch streaks... come as USERNOTICE: the kind in "msg-id", the numbers in
    // "msg-param-..." tags and, when the viewer wrote something with it, their message. Twitch's own text
    // ("system-msg") is always in English: the line says it with the Portuguese words of the Twitch site, like the
    // YouTube member notices. A kind not known here shows Twitch's text, so nothing goes missing.

    const ANONYMOUS_GIFTER = 'ananonymousgifter';

    function onTwitchNotice(message) {
        if (!settings.twitchNotices || message.params[0] !== '#' + channel) return;
        const tags = message.tags;
        // In a shared chat, a notice of another channel of the session says in "source-msg-id" what it was
        const kind = tags['msg-id'] === 'sharedchatnotice' ? tags['source-msg-id'] : tags['msg-id'];
        // A cancelled raid only matters to the channel that started it
        if (kind === 'unraid') return;
        // Each sub of a "gifting 5 subs to the community" comes too: the line of the whole gift is enough
        if (kind === 'subgift' && tags['msg-param-community-gift-id']) return;

        const login = tags.login || '';
        const text = message.params[1] || '';
        const notice = login && noticeText(kind, tags);
        if (!notice) return;
        // Bots make announcements too (Nightbot timers)
        if (settings.hideBots && kind === 'announcement' && (isCommand(text) || isTwitchBot(login, tags.badges))) return;
        const sourceRoom = otherChannelRoom(tags);
        if (sourceRoom && settings.hideOtherChannels) return;

        showLine({
            id: tags.id,
            sourceRoom,
            // In the class of the line (onc-twitch-<kind>): the overlay has a switch for subs, raids and the others
            kind: /^[a-z0-9_-]+$/.test(kind || '') ? kind : '',
            login,
            name: login === ANONYMOUS_GIFTER ? 'Anônimo' : tags['display-name'] || login,
            color: userColor(login, tags.color),
            action: false,
            bot: kind === 'announcement' && (isTwitchBot(login, tags.badges) || /bot$/.test(login)),
            parts: addOtherEmotes(splitAtPlaces(text, twitchEmotePlaces(tags.emotes))),
            notice
        }, tags.badges || '', sourceBadges(tags, sourceRoom));
    }

    // What the line says after the name, as the Twitch site says it in Portuguese: texts, and the values that change
    // (numbers, names, the plan) as { value }, which stand out (see addLine)
    function noticeText(kind, tags) {
        const param = name => tags['msg-param-' + name] || '';
        const count = name => Number(param(name)) || 0;
        const value = v => ({ value: String(v) });
        const word = (n, one, many) => n === 1 ? one : many;
        const tier = { 1000: 1, 2000: 2, 3000: 3 }[param('sub-plan')];
        const plan = param('sub-plan') === 'Prime' ? [' com o ', value('Prime')] : tier ? [' no ', value('Grupo ' + tier)] : [];

        switch (kind) {
            case 'sub': {
                const advance = count('multimonth-duration');
                return ['se inscreveu', ...plan, ...(advance > 1 ? [' com ', value(advance), ' meses de antecedência!'] : ['!'])];
            }
            case 'resub': {
                const months = count('cumulative-months');
                return ['se inscreveu', ...plan,
                    ...(months > 0 ? ['. A inscrição completou ', value(months), word(months, ' mês!', ' meses!')] : ['!'])];
            }
            case 'subgift': {
                const recipient = value(param('recipient-display-name') || param('recipient-user-name'));
                const months = count('gift-months');
                if (months > 1) return ['deu ', value(months), ' meses de presente para ', recipient, '!'];
                return ['deu uma inscrição', ...(tier > 1 ? [' do ', value('Grupo ' + tier)] : []), ' de presente para ', recipient, '!'];
            }
            case 'submysterygift': {
                const gifts = count('mass-gift-count');
                return ['está dando ', value(gifts), word(gifts, ' inscrição', ' inscrições') + ' de presente para a comunidade!'];
            }
            case 'giftpaidupgrade':
                return ['deu continuidade à inscrição de presente que recebeu de ', value(param('sender-name') || param('sender-login')), '!'];
            case 'anongiftpaidupgrade':
                return ['deu continuidade à inscrição de presente que recebeu de um usuário anônimo!'];
            case 'primepaidupgrade':
                return ['converteu a inscrição Prime para uma inscrição paga!'];
            case 'standardpayforward':
            case 'communitypayforward': {
                const from = param('prior-gifter-anonymous') === 'true'
                    ? 'um presenteador anônimo' : value(param('prior-gifter-display-name') || param('prior-gifter-user-name'));
                const to = kind === 'standardpayforward' && (param('recipient-display-name') || param('recipient-user-name'));
                return ['retribuiu o presente que recebeu de ', from, ' e presenteou ', to ? value(to) : 'a comunidade', '!'];
            }
            case 'raid':
                return ['está fazendo uma raid com um grupo de ', value(count('viewerCount')), '.'];
            case 'announcement':
                return ['fez um comunicado:'];
            case 'bitsbadgetier':
                return ['conquistou um novo distintivo de ', value(count('threshold')), ' Bits!'];
            case 'viewermilestone':
                if (param('category') === 'watch-streak') {
                    const streams = count('value');
                    return ['está com uma sequência de ', value(streams), word(streams, ' transmissão!', ' transmissões!')];
                }
                break;
        }
        // Twitch's text, without the name the line already starts with
        const system = tags['system-msg'] || '';
        const name = tags['display-name'] || tags.login || '';
        return name && system.toLowerCase().startsWith(name.toLowerCase() + ' ') ? system.slice(name.length + 1) : system;
    }

    // --- Badges --------------------------------------------------------------------------------------
    // The "badges" tag of a message ("moderator/1,subscriber/12") names each badge; its picture comes from the
    // channel's own badges (subscriber, bits), then from the global ones. The global ones ship with the app
    // (badges-globais.json, made by ferramentas\atualizar_badges.ps1) and are also read fresh from ivr.fi, a public
    // community API, when the page opens: Twitch keeps making new ones (event badges like "Gold Recap", seen missing
    // on 2026-12-14), and the list in the app is only the fallback when that read fails. The channel's come from
    // ivr.fi too. A badge not found anywhere is left out; subscriber falls back to the default one.
    // A line shown before the badges arrived gets them when they do.

    const badgeSets = { global: {}, liveGlobal: {}, channel: {}, rooms: new Map() }; // rooms: room id -> that channel's
    const BADGE_IMAGE_ID = /\/badges\/v1\/([0-9a-f-]+)\//;

    fetch('badges-globais.json')
        .then(response => response.json())
        .then(sets => { badgeSets.global = sets; refreshBadges(); })
        .catch(e => console.warn('[ONC] Could not load the global badges', e));

    // ivr.fi's list ([{ set_id, versions: [{ id, image_url_1x }] }]) as { set: { version: image id } }
    function loadIvrBadges(url, target, what) {
        const store = typeof target === 'function' ? target : sets => { badgeSets[target] = sets; };
        fetch(url)
            .then(response => response.ok ? response.json() : [])
            .then(list => {
                const sets = {};
                (Array.isArray(list) ? list : []).forEach(set => (set.versions || []).forEach(version => {
                    const m = BADGE_IMAGE_ID.exec(version.image_url_1x || '');
                    if (m) (sets[set.set_id] ??= {})[version.id] = m[1];
                }));
                store(sets);
                refreshBadges();
            })
            .catch(e => console.warn('[ONC] Could not load the ' + what + ' badges', e));
    }

    loadIvrBadges('https://api.ivr.fi/v2/twitch/badges/global', 'liveGlobal', 'current global');
    if (channel) loadIvrBadges('https://api.ivr.fi/v2/twitch/badges/channel?login=' + encodeURIComponent(channel), 'channel', 'channel');

    // A badge of a shared chat message carries the channel it was sent from ("subscriber/12@<room id>", see
    // sourceBadges): its subscriber and bits pictures are that channel's own, never the open channel's
    function badgeImageId(set, version, room) {
        const own = room ? badgeSets.rooms.get(room) : badgeSets.channel;
        return own?.[set]?.[version] || badgeSets.liveGlobal[set]?.[version] || badgeSets.global[set]?.[version]
            || (set === 'subscriber' ? badgeSets.liveGlobal.subscriber?.['0'] || badgeSets.global.subscriber?.['0'] : null);
    }

    // The badges someone has in the channel a shared chat message was typed in (Twitch sends them as "source-badges",
    // as its own chat shows them), each marked with that channel; without them, the badges of the open channel
    function sourceBadges(tags, sourceRoom) {
        const list = sourceRoom && tags['source-badges'] !== undefined ? tags['source-badges'] : null;
        if (list === null) return tags.badges || '';
        return list.split(',').filter(Boolean).map(badge => badge + '@' + sourceRoom).join(',');
    }

    function loadRoomBadges(room, login) {
        if (badgeSets.rooms.has(room)) return;
        badgeSets.rooms.set(room, {});
        loadIvrBadges('https://api.ivr.fi/v2/twitch/badges/channel?login=' + encodeURIComponent(login),
            sets => badgeSets.rooms.set(room, sets), 'shared chat channel');
    }

    function fillBadges(span) {
        span.replaceChildren();
        span.dataset.badges.split(',').forEach(badge => {
            const [set, rest = ''] = badge.split('/');
            const [version, room] = rest.split('@');
            const img = set === 'kickimg' ? kickBadge(version) : set === 'ttbadge' ? tiktokBadge(version) : twitchBadge(set, version, room);
            if (!img) return;
            img.className = (img.className ? img.className + ' ' : '') + 'tag ' + set + '-' + version;
            img.alt = set;
            span.append(img);
        });
    }

    function twitchBadge(set, version, room) {
        const imageId = badgeImageId(set, version, room);
        if (!imageId) return null;
        const base = 'https://static-cdn.jtvnw.net/badges/v1/' + imageId + '/';
        const img = document.createElement('img');
        img.src = base + '1';
        img.srcset = base + '2 2x, ' + base + '3 4x';
        return img;
    }

    function refreshBadges() {
        [...box.querySelectorAll('.badges[data-badges]'), ...newLines.querySelectorAll('.badges[data-badges]')].forEach(span => {
            fillBadges(span);
            toOverlayAgain(span.closest('.chat_line'));
        });
    }

    // --- Shared chat ("chat unido") -----------------------------------------------------------------
    // While channels share their chats, a message typed in another channel carries that channel's id
    // ("source-room-id"). Its line gets a bar in a color of that channel and, like on Twitch, starts with the
    // channel's picture. The name and picture come from ivr.fi (the community API of the channel badges), once
    // per channel. A line shown before the picture arrived gets it when it does; without it (API down) the line
    // still has its bar.

    const sourceChannels = new Map(); // room id -> { name, picture } once known, null while loading or failed

    // One color per guest channel, in the order they show up: two channels of a session never share one
    const SOURCE_COLORS = ['#9146FF', '#00C8AF', '#FFB31A', '#FF5E7A', '#3FA9F5'];
    const sourceColors = new Map();

    function sourceColor(room) {
        if (!sourceColors.has(room)) sourceColors.set(room, SOURCE_COLORS[sourceColors.size % SOURCE_COLORS.length]);
        return sourceColors.get(room);
    }

    function fillSource(span) {
        const room = span.dataset.room;
        if (!sourceChannels.has(room)) loadSourceChannel(room);
        const info = sourceChannels.get(room);
        if (!info || span.firstChild) return;
        const img = document.createElement('img');
        img.src = info.picture;
        img.alt = img.title = info.name;
        span.append(img);
    }

    function loadSourceChannel(room) {
        sourceChannels.set(room, null);
        fetch('https://api.ivr.fi/v2/twitch/user?id=' + encodeURIComponent(room))
            .then(response => response.ok ? response.json() : [])
            .then(list => {
                const user = Array.isArray(list) ? list[0] : list;
                if (!user || !user.logo) return;
                // The small size of Twitch's profile pictures (the API gives the 600x600 one)
                sourceChannels.set(room, { name: user.displayName || user.login, picture: user.logo.replace('600x600', '70x70') });
                // That channel's own badge pictures (subscriber, bits) for the badges sent from it
                if (user.login) loadRoomBadges(room, user.login);
                const selector = `.onc-source[data-room="${CSS.escape(room)}"]`;
                [...box.querySelectorAll(selector), ...newLines.querySelectorAll(selector)].forEach(span => {
                    fillSource(span);
                    toOverlayAgain(span.closest('.chat_line'));
                });
            })
            .catch(e => console.warn('[ONC] Could not load the shared chat channel ' + room, e));
    }

    // The "Filtros" of the app: blocked users, "only the listed users" (plus all VIPs / Mods, from the
    // badges tag "vip/1,subscriber/12") and their highlight. Also decides if the new-message sound rings.
    // The badges shown can differ from the ones filtered (a YouTube moderator counts as a Mod, without a Twitch badge).
    function showLine(line, badges, shownBadges = badges) {
        if (settings.blockList.includes(line.login)) return;

        const isListed = settings.vips.includes(line.login);
        let byBadge = '';
        if (settings.filterAllowAllVIPs && /(?:^|,)vip\//.test(badges)) byBadge = 'VIP';
        if (settings.filterAllowAllMods && /(?:^|,)moderator\//.test(badges)) byBadge = 'Mod'; // Mod wins over VIP
        const allowed = isListed || byBadge !== '';

        if (settings.allowedUsersOnly && !allowed) return;
        line.highlight = settings.highlightUsers && allowed ? 'highlight' + byBadge : '';
        line.badges = shownBadges;

        // The app decides if it rings (not while the sound is playing, "Quando tocar")
        if (settings.playSound && ((!settings.highlightUsers && !settings.allowedUsersOnly) || allowed))
            postToApp('onc:play-sound');

        addLine(line);
    }

    // The "emotes" tag ("25:0-4,12-16/1902:6-10") gives each emote's place counted in characters
    // (code points, so an emoji before an emote counts as one)
    function twitchEmotePlaces(emotesTag) {
        const places = [];
        (emotesTag || '').split('/').forEach(entry => {
            const [id, ranges] = entry.split(':');
            if (!ranges) return;
            ranges.split(',').forEach(range => {
                const [first, last] = range.split('-').map(Number);
                places.push({ first, last, part: name => ({ emote: twitchEmoteUrls(id), name }) });
            });
        });
        return places;
    }

    // GIFs (GIPHY, sent by tier 2 and 3 subscribers since September 2026): the "gifs" tag gives each one's
    // place the same way, then its id and its address ("0-33|<id>|https://media4.giphy.com/..."). The text
    // there is the GIF's title in brackets. Twitch asks for the address exactly as it comes.
    function gifPlaces(gifsTag) {
        const places = [];
        (gifsTag || '').split(/,(?=\d+-\d+\|)/).forEach(entry => {
            const m = /^(\d+)-(\d+)\|[^|]*\|(https:\/\/\S+)$/.exec(entry);
            if (m) places.push({ first: Number(m[1]), last: Number(m[2]), part: name => ({ gif: m[3], name }) });
        });
        return places;
    }

    // "Esconder GIFs" (Configurações > Chat): only their title, also on the lines already shown
    function showOrHideGifs() {
        document.body.classList.toggle('onc-hide-gifs', !!settings.hideGifs);
        // "Selo de primeira vez" (Configurações > Chat): the badge is always built, the setting shows it (chat.css)
        document.body.classList.toggle('onc-first-on', !!settings.firstTime);
        // "Tamanho da resposta" (Configurações > Chat): the lines of the message answered above a reply (0 = all of it)
        document.body.style.setProperty('--reply-lines', settings.replyLines > 0 ? settings.replyLines : 'none');
        // "Estilo das mensagens" (Configurações > Aparência): cards, also on the lines already shown; "Agrupar mensagens
        // seguidas": a person's messages in a row on one card (only with the cards; chat.css)
        document.body.classList.toggle('onc-cards', !!settings.cards);
        document.body.classList.toggle('onc-group', !!settings.group);
    }

    // The message split at the places of its emotes and GIFs; the text around them stays text
    function splitAtPlaces(text, places) {
        if (!places.length) return [text];
        places.sort((a, b) => a.first - b.first);

        const chars = Array.from(text);
        const parts = [];
        let next = 0;
        places.forEach(place => {
            if (place.first < next || place.last >= chars.length) return;
            if (place.first > next) parts.push(chars.slice(next, place.first).join(''));
            parts.push(place.part(chars.slice(place.first, place.last + 1).join('')));
            next = place.last + 1;
        });
        if (next < chars.length) parts.push(chars.slice(next).join(''));
        return parts;
    }

    function twitchEmoteUrls(id) {
        const base = 'https://static-cdn.jtvnw.net/emoticons/v2/' + encodeURIComponent(id) + '/default/dark/';
        return { src: base + '1.0', srcset: base + '2.0 2x, ' + base + '3.0 4x' };
    }

    // --- Emotes of BetterTTV, FrankerFaceZ and 7TV ---------------------------------------------------
    // Words of a message that are emotes of those sites become pictures. The channel's emotes win over the
    // global ones; with the same name on two sites: 7TV, then BTTV, then FFZ. Public addresses, no key needed.

    const emoteSets = { channel: [new Map(), new Map(), new Map()], global: [new Map(), new Map(), new Map()] };
    const SEVEN_TV = 0, BTTV = 1, FFZ = 2;

    // BTTV's overlay emotes (drawn over the emote before them); 7TV marks its own with flag 1
    const BTTV_ZERO_WIDTH = new Set(['cvHazmat', 'cvMask', 'IceCold', 'SoSnowy', 'TopHat', 'SantaHat', 'ReinDeer', 'CandyCane']);

    const sevenTvEmote = e => {
        const base = 'https://cdn.7tv.app/emote/' + e.id + '/';
        return { code: e.name, src: base + '1x.webp', srcset: base + '2x.webp 2x, ' + base + '4x.webp 4x', zeroWidth: (e.flags & 1) === 1 };
    };
    const bttvEmote = e => {
        const base = 'https://cdn.betterttv.net/emote/' + e.id + '/';
        return { code: e.code, src: base + '1x', srcset: base + '2x 2x, ' + base + '3x 4x', zeroWidth: BTTV_ZERO_WIDTH.has(e.code) };
    };
    const ffzEmote = e => ({
        code: e.code,
        src: e.images['1x'],
        srcset: [e.images['2x'] && e.images['2x'] + ' 2x', e.images['4x'] && e.images['4x'] + ' 4x'].filter(Boolean).join(', ')
    });

    // "modifier" emotes of BTTV/FFZ change the emote next to them in their own extension; here they stay text
    function loadEmotes(url, target, list, toEmote) {
        return fetch(url)
            .then(response => response.ok ? response.json() : null) // 404: the channel doesn't use that site
            .then(data => (list(data) || []).forEach(e => {
                if (e.modifier) return;
                const emote = toEmote(e);
                if (emote.code && emote.src) target.set(emote.code, emote);
            }))
            .catch(e => console.warn('[ONC] Could not load the emotes from ' + url, e));
    }

    loadEmotes('https://7tv.io/v3/emote-sets/global', emoteSets.global[SEVEN_TV], d => d && d.emotes, sevenTvEmote);
    loadEmotes('https://api.betterttv.net/3/cached/emotes/global', emoteSets.global[BTTV], d => d, bttvEmote);
    loadEmotes('https://api.betterttv.net/3/cached/frankerfacez/emotes/global', emoteSets.global[FFZ], d => d, ffzEmote);

    // --- Cheers (Bits) -------------------------------------------------------------------------------
    // A message with Bits (tag "bits") has words like "Cheer100": a cheermote prefix and the Bits it gives. Each one
    // becomes the cheermote's picture (animated) for the highest tier it reaches, then the number in the tier's color,
    // like on Twitch. The global cheermotes and the channel's own come from Twitch's public GraphQL (the address its
    // own site uses, no login); the picture's address is built from the group's template, with the prefix in lowercase.

    const cheermotes = new Map(); // lowercase prefix -> { template, tiers (highest first) }
    let cheerColors = [];         // [{ bits, color }], highest first

    function loadCheermotes(roomId) {
        const query = '{ cheerConfig { displayConfig { colors { bits color } } groups { templateURL nodes { prefix tiers { bits } } } } '
            + 'user(id: ' + JSON.stringify(roomId) + ') { cheer { cheerGroups { templateURL nodes { prefix tiers { bits } } } } } }';
        return fetch('https://gql.twitch.tv/gql', {
            method: 'POST',
            headers: { 'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko' },
            body: JSON.stringify({ query })
        })
            .then(response => response.ok ? response.json() : null)
            .then(result => {
                const data = result && result.data;
                if (!data) return;
                cheerColors = ((data.cheerConfig && data.cheerConfig.displayConfig.colors) || []).sort((a, b) => b.bits - a.bits);
                const groups = [...((data.cheerConfig && data.cheerConfig.groups) || []),
                                ...((data.user && data.user.cheer && data.user.cheer.cheerGroups) || [])];
                groups.forEach(group => (group.nodes || []).forEach(node => cheermotes.set(node.prefix.toLowerCase(), {
                    template: group.templateURL,
                    tiers: (node.tiers || []).map(t => t.bits).sort((a, b) => b - a)
                })));
            })
            .catch(e => console.warn('[ONC] Could not load the cheermotes', e));
    }

    function cheerPart(word) {
        const m = /^([a-z]+?)(\d+)$/i.exec(word);
        const cheermote = m && cheermotes.get(m[1].toLowerCase());
        const bits = m ? Number(m[2]) : 0;
        const tier = cheermote && cheermote.tiers.find(t => t <= bits);
        if (!tier) return null;
        const url = scale => cheermote.template.replace('PREFIX', m[1].toLowerCase()).replace('BACKGROUND', darkTheme ? 'dark' : 'light')
            .replace('ANIMATION', 'animated').replace('TIER', tier).replace('SCALE', scale).replace('EXTENSION', 'gif');
        const color = (cheerColors.find(c => c.bits <= bits) || {}).color;
        return { emote: { src: url(1), srcset: url(2) + ' 2x, ' + url(4) + ' 4x' }, name: word, cheer: { bits, color } };
    }

    // Splits the text parts of a message with Bits at its cheer words
    function addCheers(parts) {
        const result = [];
        parts.forEach(part => {
            if (typeof part !== 'string') {
                result.push(part);
                return;
            }
            let text = '';
            part.split(' ').forEach((word, i) => {
                if (i > 0) text += ' ';
                const cheer = cheerPart(word);
                if (!cheer) {
                    text += word;
                    return;
                }
                if (text) result.push(text);
                result.push(cheer);
                text = '';
            });
            if (text) result.push(text);
        });
        return result;
    }

    // --- Bots ----------------------------------------------------------------------------------------
    // "Esconder bots e comandos": on Twitch a bot is an account with Twitch's own "Chat Bot" badge (bot-badge, given to
    // bots that send through the chat API) or one on FrankerFaceZ's public list of known bots (Nightbot,
    // StreamElements, Moobot...). Not the name: a person can be called "...bot". YouTube and Kick have neither, so
    // there the name ending in "bot" is still the sign.
    const knownBots = new Set();
    const knownBotsLoad = fetch('https://api.frankerfacez.com/v1/badge/bot')
        .then(response => response.ok ? response.json() : null)
        .then(data => Object.values((data && data.users) || {}).flat().forEach(login => knownBots.add(String(login).toLowerCase())))
        .catch(e => console.warn('[ONC] Could not load the list of known bots', e));

    function isTwitchBot(login, badges) {
        return /(?:^|,)bot-badge\//.test(badges || '') || knownBots.has(login);
    }

    // A command (like !discord): the message starts with one of the "Prefixos dos comandos" of the Chat tab. Decided only
    // here: "Esconder bots e comandos" leaves it out, and with that switch off the line goes to the overlay marked
    // (data-command) for its "Esconder comandos", so both always agree. A message that starts with an emote is not one
    // ("LUL !!!"): on Twitch the emote's code comes first in the text, on the other platforms see commandText.
    function isCommand(text) {
        const start = String(text || '').trimStart();
        const prefixes = Array.isArray(settings.commandPrefixes) ? settings.commandPrefixes : ['!'];
        return prefixes.some(prefix => prefix && start.startsWith(prefix));
    }

    // The text a command is looked for in, from a message in parts (YouTube, TikTok, Kick): nothing when the first part
    // that is not blank is an emote or a picture
    function commandText(parts) {
        const list = parts || [];
        const first = list.find(part => typeof part !== 'string' || part.trim());
        return typeof first === 'string' ? list.filter(part => typeof part === 'string').join('') : '';
    }

    // The chat's messages wait (up to 3 s) until the channel's emotes arrived, so the first ones get them too.
    // The channel id comes with the ROOMSTATE of the channel; its emotes are loaded once per page.
    let heldMessages = [];
    let channelEmotesFor = null;

    function loadChannelEmotes(roomId) {
        if (channelEmotesFor === roomId) return;
        channelEmotesFor = roomId;
        const id = encodeURIComponent(roomId);
        const loads = [
            loadEmotes('https://7tv.io/v3/users/twitch/' + id, emoteSets.channel[SEVEN_TV],
                d => d && d.emote_set && d.emote_set.emotes, sevenTvEmote),
            loadEmotes('https://api.betterttv.net/3/cached/users/twitch/' + id, emoteSets.channel[BTTV],
                d => d && (d.channelEmotes || []).concat(d.sharedEmotes || []), bttvEmote),
            loadEmotes('https://api.betterttv.net/3/cached/frankerfacez/users/twitch/' + id, emoteSets.channel[FFZ], d => d, ffzEmote),
            loadCheermotes(roomId)
        ];
        // The list of known bots too, so the first messages of a bot are hidden as well
        Promise.race([Promise.all([...loads, knownBotsLoad]), new Promise(resolve => setTimeout(resolve, 3000))]).then(releaseHeldMessages);
    }

    function releaseHeldMessages() {
        if (!heldMessages) return;
        const messages = heldMessages;
        heldMessages = null;
        messages.forEach(handleLine);
    }

    function findEmote(word) {
        for (const sets of [emoteSets.channel, emoteSets.global]) {
            for (const set of sets) {
                const emote = set.get(word);
                if (emote) return emote;
            }
        }
        return null;
    }

    // Splits the text parts of a message at the emote words. A word may have punctuation around it ("LUL!").
    function addOtherEmotes(parts) {
        const result = [];
        parts.forEach(part => {
            if (typeof part !== 'string') {
                result.push(part);
                return;
            }
            let text = '';
            part.split(' ').forEach((word, i) => {
                if (i > 0) text += ' ';
                let emote = findEmote(word);
                let before = '', name = word, after = '';
                if (!emote) {
                    const m = /^([~!@#$%^&*()]*)(.+?)([~!@#$%^&*()]*)$/.exec(word);
                    if (m && (m[1] || m[3])) {
                        emote = findEmote(m[2]);
                        [before, name, after] = [m[1], m[2], m[3]];
                    }
                }
                if (!emote) {
                    text += word;
                    return;
                }
                if (text + before) result.push(text + before);
                result.push({ emote, name });
                text = after;
            });
            if (text) result.push(text);
        });
        return result;
    }

    // Users without a color get one of Twitch's default colors. On the dark theme, a color too dark to read
    // on the black background is made lighter.
    const DEFAULT_COLORS = ['#FF0000', '#0000FF', '#008000', '#B22222', '#FF7F50', '#9ACD32', '#FF4500', '#2E8B57',
                            '#DAA520', '#D2691E', '#5F9EA0', '#1E90FF', '#FF69B4', '#8A2BE2', '#00FF7F'];
    const colorCache = new Map();

    function userColor(login, color) {
        if (!/^#[0-9a-f]{6}$/i.test(color || '')) color = DEFAULT_COLORS[login.charCodeAt(0) % DEFAULT_COLORS.length];
        if (!darkTheme) return color;

        let readable = colorCache.get(color);
        if (!readable) {
            let [r, g, b] = [1, 3, 5].map(i => parseInt(color.substr(i, 2), 16));
            // YIQ brightness: 128 and above reads well on black. Each step mixes in some white.
            while ((r * 299 + g * 587 + b * 114) / 1000 < 128) {
                r = Math.round(r + (255 - r) * 0.15);
                g = Math.round(g + (255 - g) * 0.15);
                b = Math.round(b + (255 - b) * 0.15);
            }
            readable = '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('');
            colorCache.set(color, readable);
        }
        return readable;
    }

    // A name with something to see: not only spaces, invisible characters (zero width, unassigned like U+FFF4) or blank
    // letters (the Hangul filler ㅤ, the empty Braille cell). Some TikTok nicknames are made of these on purpose.
    const VISIBLE = /[^\p{White_Space}\p{Cc}\p{Cf}\p{Cn}\p{M}ᅟᅠㅤﾠ⠀]/u;

    // The name shown: an invisible one gives way to the login (the @ on TikTok and YouTube)
    function shownName(line) {
        return VISIBLE.test(line.name || '') || !line.login ? line.name : line.login;
    }

    function addLine(line) {
        const div = buildLine(line);
        newLines.appendChild(div);
        scheduleLayout();
        toOverlay({ t: 'line', html: div.outerHTML });
    }

    // One chat line: time, name, ":" and the message (a /me message has no ":" and is in the user's color)
    function buildLine(line) {
        const div = document.createElement('div');
        div.className = 'chat_line';
        if (line.highlight) div.classList.add(line.highlight);
        if (line.redemption) div.classList.add('onc-redemption');
        if (line.reward) {
            div.dataset.rewardBy = line.reward.by;
            div.dataset.reward = line.reward.text;
            if (line.reward.paired) div.dataset.paired = '';
        }
        if (line.id) div.dataset.id = line.id;
        if (line.twitchUser && line.id) modTargets.set(div, line.twitchUser);
        div.dataset.nick = line.login;
        div.dataset.ov = ++overlayLines;
        // For the overlay's "Esconder bots" and "Esconder comandos" (this chat's own switch already left them out when
        // it is on)
        if (line.bot) div.dataset.bot = '';
        if (line.command) div.dataset.command = '';
        div.dataset.timestamp = Date.now();
        div.style.setProperty('--user-color', line.color);
        // "Estilo das mensagens" = Cartões: who sent it (platform, name and the channel of a shared chat), to join the
        // messages someone sends in a row (see groupLines). Notices, Super Chats, redemptions and replies always stand
        // alone (a reply answers one message: the user's rule, 2026-12-13).
        if (!line.notice && !line.superchat && !line.redemption && !line.reply)
            div.dataset.group = (line.platform || 'twitch') + '|' + (line.login || line.name || '') + '|' + (line.sourceRoom || '');

        const time = document.createElement('span');
        time.className = 'time_stamp';
        time.textContent = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

        const nick = document.createElement('span');
        nick.className = 'nick';
        nick.style.color = line.color;
        nick.textContent = shownName(line);

        const message = document.createElement('span');
        message.className = 'message';
        if (line.action) message.style.color = line.color;
        appendParts(message, line.parts);
        linkify(message);

        // A reply: the message it answers above the line
        if (line.reply) div.append(buildReply(line.reply));
        div.append(time);
        // Chat Multiplataforma: where the message came from (hidden by CSS while it is off, see showPlatforms)
        const platform = document.createElement('span');
        platform.className = 'onc-platform ' + (line.platform || 'twitch');
        platform.title = { youtube: 'YouTube', kick: 'Kick', tiktok: 'TikTok' }[line.platform] || 'Twitch';
        div.append(platform);
        if (line.sourceRoom) {
            const source = document.createElement('span');
            source.className = 'onc-source';
            source.dataset.room = line.sourceRoom;
            fillSource(source);
            div.classList.add('onc-other-channel');
            div.style.setProperty('--source-color', sourceColor(line.sourceRoom));
            div.append(source);
        }
        if (line.badges) {
            const badges = document.createElement('span');
            badges.className = 'badges';
            badges.dataset.badges = line.badges;
            fillBadges(badges);
            div.append(badges);
        }
        // "Primeira vez": the first message of someone in the channel (only Twitch says it), right before the name
        if (line.firstMessage) {
            const first = document.createElement('span');
            first.className = 'onc-first';
            first.textContent = 'Primeira vez';
            div.classList.add('onc-first-message');
            div.append(first);
        }
        div.append(nick);
        // A notice ("virou membro do canal!" on YouTube, a sub or a raid on Twitch, a gift on TikTok) in the platform's
        // color, then the message if there is one (on its own line, see chat.css). Its values ({ value }) stand out; a
        // TikTok gift shows its picture ({ image, name }) like an emote.
        if (line.notice) {
            const notice = document.createElement('span');
            notice.className = 'onc-notice';
            [].concat(line.notice).forEach(part => {
                if (typeof part === 'string') {
                    notice.append(part);
                    return;
                }
                if (part.image) {
                    const img = document.createElement('img');
                    img.className = 'emoticon onc-notice-image';
                    img.src = part.image;
                    img.alt = img.title = part.name || '';
                    notice.append(img, ' ');
                    return;
                }
                const value = document.createElement('span');
                value.className = 'onc-notice-value';
                value.textContent = part.value;
                notice.append(value);
            });
            div.classList.add('onc-notice-line', 'onc-notice-' + (line.platform || 'twitch'));
            if (line.kind) div.classList.add('onc-' + (line.platform || 'twitch') + '-' + line.kind);
            div.append(' ', notice);
        } else if (!line.action) {
            const colon = document.createElement('span');
            colon.className = 'colon';
            colon.textContent = ':';
            div.append(colon);
        }
        // YouTube Super Chat: the amount in its color before the message
        if (line.superchat) {
            const amount = document.createElement('span');
            amount.className = 'onc-superchat-amount';
            amount.textContent = line.superchat.amount;
            div.classList.add('onc-superchat');
            div.style.setProperty('--superchat-color', line.superchat.color);
            message.prepend(amount, ' ');
        }
        // The space after the name (a no-break one) in its own element: the cards hide it, where the name and the text
        // are laid out apart (chat.css)
        const gap = document.createElement('span');
        gap.className = 'onc-gap';
        gap.textContent = '\u00a0';
        div.append(gap, message);
        return div;
    }

    // An emote that was still downloading when its line was made (.onc-loading, its name before it in .onc-emote-wait):
    // when it comes, the image takes the name's place; if it never comes, the name stays. Listened on the image itself:
    // a new line waits off the page for a moment (newLines, see scheduleLayout), and a fast emote (Twitch's own) comes
    // right then, where a listener on the page would never hear it.
    function watchEmote(img) {
        if (img.complete) {
            emoteSettled(img);
            return;
        }
        img.addEventListener('load', () => emoteSettled(img), { once: true });
    }

    function emoteSettled(img) {
        if (!img.classList.contains('onc-loading') || !img.naturalWidth) return;
        img.classList.remove('onc-loading');
        const wait = img.previousElementSibling;
        if (wait && wait.classList.contains('onc-emote-wait')) wait.remove();
        // The image can be a little taller than its name: the newest line stays in view (the chat's own load listener
        // ran before this swap)
        if (box.contains(img) && pinned && pause === 'live') scrollToBottom();
    }

    // The parts of a message (text, emotes, GIFs, cheers) into an element
    function appendParts(target, parts) {
        parts.forEach(part => {
            if (typeof part === 'string') {
                target.append(part);
                return;
            }
            if (part.gif) {
                // Both are there, the setting shows one (see showOrHideGifs); a hidden GIF isn't even downloaded
                const title = document.createElement('span');
                title.className = 'onc-gif-title';
                title.textContent = part.name;
                const gif = document.createElement('img');
                gif.className = 'onc-gif';
                gif.loading = 'lazy';
                gif.src = part.gif;
                gif.alt = gif.title = part.name;
                target.append(title, gif);
                return;
            }
            const img = document.createElement('img');
            img.className = 'emoticon';
            img.src = part.emote.src;
            if (part.emote.srcset) img.srcset = part.emote.srcset;
            img.alt = img.title = part.name;
            if (!(part.emote.zeroWidth && stackOnPreviousEmote(target, img))) {
                // Still downloading (a slow emote server, 7TV took up to 13 s in a busy chat): its name in its place
                // until it comes, so a message of emotes is never blank (see emoteSettled)
                if (!img.complete) {
                    const wait = document.createElement('span');
                    wait.className = 'onc-emote-wait';
                    wait.textContent = part.name;
                    img.classList.add('onc-loading');
                    target.append(wait);
                    watchEmote(img);
                }
                target.append(img);
            }
            if (part.cheer) {
                const bits = document.createElement('span');
                bits.className = 'onc-cheer-bits';
                bits.textContent = part.cheer.bits;
                if (part.cheer.color) bits.style.color = part.cheer.color;
                target.append(bits);
            }
        });
    }

    // --- Oversized characters ----------------------------------------------------------------------
    // Some characters are drawn much taller than a line (cuneiform signs like 𒐫, "zalgo" text with piles of accents...):
    // with the fixed line height they would cover the name and the messages around. A character keeps at most a few
    // accents (real writing needs no more; zalgo has dozens), then each unusual character (with its accents) is measured
    // once in the font of its place, and one that would leave its line is drawn smaller, just enough to fit. Lines of
    // common text (Latin letters and punctuation) skip all this.

    const COMMON_TEXT = /^[\u0000-\u024f\u2000-\u206f]*$/;
    // The room around the baseline in a line, in font sizes (the line height is 24px for 18px letters)
    const ROOM_UP = 1.0;
    const ROOM_DOWN = 0.32;
    const MAX_MARKS = 4; // accents on one character (Hindi or Tibetan clusters can have a few)
    const MARK = /\p{M}/gu;
    const glyphCanvas = document.createElement('canvas').getContext('2d');
    const graphemes = new Intl.Segmenter('pt-BR', { granularity: 'grapheme' });
    const glyphScales = new Map(); // "<font>|<character>" -> the size to draw it (1 = as it is)

    function glyphScale(grapheme, font) {
        const key = font + '|' + grapheme;
        let scale = glyphScales.get(key);
        if (scale === undefined) {
            glyphCanvas.font = font;
            const ink = glyphCanvas.measureText(grapheme);
            const up = ink.actualBoundingBoxAscent / 100;
            const down = ink.actualBoundingBoxDescent / 100;
            // A little over the room is fine (accented capitals, emoji, Tibetan stacks): only the oversized shrink
            scale = up > ROOM_UP * 1.1 || down > ROOM_DOWN * 1.4
                ? Math.min(ROOM_UP / up, ROOM_DOWN / Math.max(down, 0.01))
                : 1;
            if (glyphScales.size >= 3000) glyphScales.clear();
            glyphScales.set(key, scale);
        }
        return scale;
    }

    function fitOversized(line) {
        if (COMMON_TEXT.test(line.textContent)) return;
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        const texts = [];
        while (walker.nextNode()) texts.push(walker.currentNode);
        texts.forEach(node => {
            const text = node.nodeValue;
            // Already fitted: a reply copies the message it answers as shown (buildReply)
            if (COMMON_TEXT.test(text) || node.parentElement.closest('.onc-fit')) return;
            const style = getComputedStyle(node.parentElement);
            const font = `${style.fontStyle} ${style.fontWeight} 100px ${style.fontFamily}`;
            const parts = document.createDocumentFragment();
            let plain = '';
            let small = null; // the run of oversized characters being drawn at the same size
            let changed = false;
            for (const { segment } of graphemes.segment(text)) {
                let marks = 0;
                const grapheme = segment.length > MAX_MARKS + 2 ? segment.replace(MARK, m => ++marks > MAX_MARKS ? '' : m) : segment;
                changed ||= grapheme !== segment;
                const scale = COMMON_TEXT.test(grapheme) ? 1 : glyphScale(grapheme, font);
                if (scale === 1) {
                    plain += grapheme;
                    small = null;
                    continue;
                }
                changed = true;
                const size = scale.toFixed(2) + 'em';
                if (small && small.style.fontSize === size) {
                    small.textContent += grapheme;
                    continue;
                }
                if (plain) parts.append(plain);
                plain = '';
                small = document.createElement('span');
                small.className = 'onc-fit';
                small.style.fontSize = size;
                small.textContent = grapheme;
                parts.append(small);
            }
            if (!changed) return;
            if (plain) parts.append(plain);
            node.replaceWith(parts);
        });
    }

    // Web addresses in a message become links (opened in the user's browser by the app, and only
    // while the borders are visible: the app sets "onc-links-on", see MainWindow.Links.cs)
    const LINK = /\b(?:https?:\/\/|www\.)[^\s<>"]+[^\s<>".,:;!?)\]'}]/gi;

    function linkify(root) {
        // Quick check on the whole text first (no \b here: an emote between two words joins their text)
        if (!/https?:\/\/|www\./i.test(root.textContent)) return;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const texts = [];
        while (walker.nextNode()) texts.push(walker.currentNode);
        texts.forEach(node => {
            const text = node.nodeValue;
            const parts = document.createDocumentFragment();
            let last = 0;
            for (const match of text.matchAll(LINK)) {
                parts.append(text.slice(last, match.index));
                const a = document.createElement('a');
                a.className = 'onc-link';
                a.href = /^www\./i.test(match[0]) ? 'https://' + match[0] : match[0];
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.textContent = match[0];
                parts.append(a);
                last = match.index + match[0].length;
            }
            if (last === 0) return;
            parts.append(text.slice(last));
            node.replaceWith(parts);
        });
    }

    // An overlay emote (a hat, snow...) is drawn over the emote right before it, if there is one
    function stackOnPreviousEmote(message, img) {
        const isEmote = node => node && node.nodeType === Node.ELEMENT_NODE &&
            (node.classList.contains('emoticon') || node.classList.contains('onc-stack'));
        let previous = message.lastChild;
        if (previous && previous.nodeType === Node.TEXT_NODE && !previous.nodeValue.trim() && isEmote(previous.previousSibling)) {
            previous.remove();
            previous = message.lastChild;
        }
        if (!isEmote(previous)) return false;

        let stack = previous;
        if (!stack.classList.contains('onc-stack')) {
            stack = document.createElement('span');
            stack.className = 'onc-stack';
            previous.replaceWith(stack);
            stack.append(previous);
        }
        img.classList.add('onc-overlay');
        stack.append(img);
        return true;
    }

    function removeLines(selector) {
        box.querySelectorAll(selector).forEach(line => line.remove());
        newLines.querySelectorAll(selector).forEach(line => line.remove());
        regroup();
        toOverlay({ t: 'remove', selector });
        refreshMarker(); // the count of a pause
        refreshReadingPill();
    }

    // A moderator deleted messages (one, or all of someone timed out or banned), on any platform: like on Twitch, the
    // line stays with the name and the text becomes "<mensagem excluída>" (user's choice, 2026-11-13; before, the line
    // went away). The live overlay still takes them out. Notices (a sub, a gift) go away as before.
    const DELETED_TEXT = '<mensagem excluída>';

    function deleteLines(selector) {
        let removed = false;
        [box, newLines].forEach(parent => parent.querySelectorAll(selector).forEach(line => {
            const message = line.querySelector(':scope > .message');
            if (!message || line.classList.contains('onc-notice-line')) {
                line.remove();
                removed = true;
                return;
            }
            if (line.classList.contains('onc-deleted')) return;
            line.classList.add('onc-deleted');
            modTargets.delete(line); // nothing more to delete there (a timeout of who sent it: on another message)
            if (line === modLine) hideModBar();
            message.style.color = '';
            message.textContent = DELETED_TEXT;
        }));
        toOverlay({ t: 'remove', selector });
        if (removed) {
            regroup();
            refreshMarker(); // the count of a pause
            refreshReadingPill();
        }
    }

    // --- Moderation ---------------------------------------------------------------------------------
    // With the connected account owning or moderating the open channel (the app tells: oncChat.moderation) and the
    // borders shown (the window takes clicks), the mouse over a Twitch message shows a small bar at its right: delete
    // the message, time out who sent it (a menu: 1 min to 1 day) or ban them (a second click confirms). The request goes
    // to the app (onc:mod:{...}, Twitch/ModeracaoNoCanal.cs); the line goes away when Twitch says so in the chat
    // (CLEARMSG / CLEARCHAT) and the app tells how it went (oncChat.moderationNotice). The bar is not part of the lines
    // (they also go to the overlay as they are). No buttons on the account's own messages, on the broadcaster's, and on
    // the moderators' unless the account owns the channel (Twitch refuses them).

    const modTargets = new WeakMap(); // chat line → { id, badges } of who sent it
    let moderation = { can: false, owner: false, self: '' };
    const TIMEOUTS = [[60, '1 min'], [600, '10 min'], [3600, '1 hora'], [86400, '1 dia']];
    const ICONS = {
        delete: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M7 7v4M9 7v4"/>',
        timeout: '<circle cx="8" cy="8.5" r="5.5"/><path d="M8 5.5v3l2 1.5M6.5 1.5h3"/>',
        ban: '<circle cx="8" cy="8" r="5.5"/><path d="M4.1 11.9l7.8-7.8"/>'
    };
    const icon = name => `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" ` +
        `stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;

    const modBar = document.createElement('div');
    modBar.id = 'onc-mod';
    // The menu and "Banir?" open to the left (the bar is pinned at the right): the icons never move under the mouse, so
    // a quick second click can't land on a timeout by accident
    modBar.innerHTML = '<div class="onc-mod-times">' + TIMEOUTS.map(([s, text]) => `<button data-s="${s}">${text}</button>`).join('') + '</div>' +
        `<button class="onc-mod-delete" title="Apagar a mensagem">${icon('delete')}</button>` +
        `<button class="onc-mod-timeout" title="Suspender (timeout)">${icon('timeout')}</button>` +
        `<button class="onc-mod-ban" title="Banir do chat"><span class="onc-mod-confirm">Banir?</span>${icon('ban')}</button>`;
    document.body.append(modBar);
    let modLine = null;     // the line the bar is on
    let modLocked = false;  // the timeout menu or the ban confirmation is open: the bar stays on that line
    let modFrame = 0;
    let banTimer = 0;
    let banAskedAt = 0;

    function canModerate(line) {
        const user = line && modTargets.get(line);
        if (!user || !moderation.can || !document.body.classList.contains('onc-links-on') || !line.isConnected) return false;
        if (line.dataset.nick === moderation.self) return false;
        if (/(?:^|,)broadcaster\//.test(user.badges)) return false;
        return moderation.owner || !/(?:^|,)moderator\//.test(user.badges);
    }

    function showModBar(line) {
        if (modLine === line) return;
        if (modLine) modLine.classList.remove('onc-mod-target');
        modLine = line;
        line.classList.add('onc-mod-target');
        modBar.classList.add('shown');
        followLine();
    }

    function hideModBar() {
        if (modLine) modLine.classList.remove('onc-mod-target');
        modLine = null;
        modLocked = false;
        modBar.classList.remove('shown', 'times', 'confirm');
        clearTimeout(banTimer);
        cancelAnimationFrame(modFrame);
    }

    // The bar goes with its line while new messages push it up; out of the chat, it goes away
    function followLine() {
        cancelAnimationFrame(modFrame);
        if (!modLine) return;
        const rect = modLine.getBoundingClientRect();
        const chat = box.getBoundingClientRect();
        if (!modLine.isConnected || rect.bottom < chat.top + 4 || rect.top > chat.bottom - 4 || !canModerate(modLine)) {
            hideModBar();
            return;
        }
        modBar.style.top = Math.max(chat.top + 2, rect.top) + 'px';
        modFrame = requestAnimationFrame(followLine);
    }

    document.addEventListener('mousemove', e => {
        if (modLocked || modBar.contains(e.target)) return;
        const line = e.target.closest && e.target.closest('#chat_box .chat_line');
        if (line && canModerate(line)) showModBar(line);
        else hideModBar();
    });
    document.documentElement.addEventListener('mouseleave', () => {
        if (!modLocked) hideModBar();
    });
    document.addEventListener('mousedown', e => {
        if (modLocked && !modBar.contains(e.target)) hideModBar();
    });
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && modLine) hideModBar();
    });

    function sendModeration(action, seconds) {
        const line = modLine;
        const user = line && modTargets.get(line);
        if (!user) return;
        const nick = line.querySelector('.nick');
        postToApp('onc:mod:' + JSON.stringify({
            a: action,
            msg: line.dataset.id || '',
            uid: user.id,
            name: nick ? nick.textContent : line.dataset.nick,
            s: seconds
        }));
        hideModBar();
    }

    modBar.querySelector('.onc-mod-delete').addEventListener('click', () => sendModeration('delete'));
    modBar.querySelector('.onc-mod-timeout').addEventListener('click', () => {
        modBar.classList.remove('confirm');
        modLocked = modBar.classList.toggle('times');
    });
    modBar.querySelectorAll('.onc-mod-times button').forEach(button =>
        button.addEventListener('click', () => sendModeration('timeout', Number(button.dataset.s))));
    modBar.querySelector('.onc-mod-ban').addEventListener('click', () => {
        if (modBar.classList.contains('confirm')) {
            // A double click isn't a confirmation: the second click has to come after reading "Banir?"
            if (Date.now() - banAskedAt > 400) sendModeration('ban');
            return;
        }
        // A ban doesn't end by itself: the second click confirms (the button says "Banir?" for a few seconds)
        banAskedAt = Date.now();
        modBar.classList.remove('times');
        modBar.classList.add('confirm');
        modLocked = true;
        clearTimeout(banTimer);
        banTimer = setTimeout(() => {
            modBar.classList.remove('confirm');
            modLocked = modBar.classList.contains('times');
        }, 4000);
    });

    // --- Viewers ------------------------------------------------------------------------------------
    // "Mostrar viewers" without the borders (with them, the app's channel strip shows them): at the top right, each
    // platform's logo and how many are watching, one under the other, and the sum (only with more than one). Over the
    // chat (it doesn't push the messages down); the scroll mode banner goes under it (--onc-viewers-h). The app counts them (Chat/ContagemDeViewers.cs) and sends { items: [{ platform, text }], total } or null.

    const viewersBar = document.createElement('div');
    viewersBar.id = 'onc-viewers';

    function showViewers(viewers) {
        const items = viewers && Array.isArray(viewers.items) ? viewers.items : [];
        if (!items.length) {
            viewersBar.remove();
            document.body.style.setProperty('--onc-viewers-h', '0px');
            return;
        }
        viewersBar.replaceChildren(...items.map(item => {
            const part = document.createElement('span');
            part.className = 'onc-viewers-item';
            const icon = document.createElement('span');
            icon.className = 'onc-platform ' + String(item.platform || '');
            part.append(icon, String(item.text || ''));
            return part;
        }));
        if (viewers.total) {
            const total = document.createElement('span');
            total.className = 'onc-viewers-total';
            total.append('Total ', Object.assign(document.createElement('b'), { textContent: String(viewers.total) }));
            viewersBar.append(total);
        }
        if (!viewersBar.isConnected) document.body.appendChild(viewersBar);
        document.body.style.setProperty('--onc-viewers-h', (viewersBar.offsetHeight + 4) + 'px');
    }

    // --- Scrolling -----------------------------------------------------------------------------------
    // The newest message stays in view ("pinned"). In "modo rolagem" (the window takes clicks) the chat can be
    // scrolled back: new messages then don't pull it down, and old lines are kept longer while being read.

    let pinned = true;
    const isAtBottom = () => box.scrollHeight - box.scrollTop - box.clientHeight < 4;
    const scrollToBottom = () => { box.scrollTop = box.scrollHeight; };

    const scrollBanner = document.createElement('div');
    scrollBanner.id = 'onc-scroll-banner';
    scrollBanner.className = 'onc-pill';
    scrollBanner.addEventListener('click', () => postToApp('onc:exit-scroll-mode'));
    const newMessages = document.createElement('div');
    newMessages.id = 'onc-new-messages';
    newMessages.className = 'onc-pill';
    newMessages.textContent = '↓ Novas mensagens';
    newMessages.addEventListener('click', pin);
    document.body.append(scrollBanner, newMessages);

    function pin() {
        pinned = true;
        newMessages.style.display = 'none';
        scrollToBottom();
    }

    // Only the user unpins the chat (the wheel, or dragging the scroll bar): lines taken out at the top also
    // move the scroll position, and that must not stop the chat from following the new messages.
    let dragging = false;
    box.addEventListener('wheel', (e) => {
        if (pause === 'reading') wheelHoldUntil = performance.now() + WHEEL_HOLD_MS;
        if (e.deltaY < 0 && box.scrollTop > 0) pinned = false;
    }, { passive: true });
    box.addEventListener('pointerdown', () => { dragging = true; });
    window.addEventListener('pointerup', () => { dragging = false; });

    // Paused or reading, the pause decides (see "Pause"): reaching the bottom by hand doesn't end a pause
    box.addEventListener('scroll', () => {
        if (pause !== 'live') return;
        if (isAtBottom()) pin();
        else if (dragging) pinned = false;
    });

    // New lines go on screen together every LINE_BATCH_MS (then old lines are taken out and the newest one
    // scrolled into view): in a busy chat the page is drawn a few times a second, not once per message,
    // which keeps the GPU work beside the game low.
    const newLines = document.createDocumentFragment();
    let layoutPending = false;
    function scheduleLayout() {
        if (layoutPending) return;
        layoutPending = true;
        setTimeout(layoutLines, LINE_BATCH_MS);
    }

    // "Agrupar mensagens seguidas" (with the Cartões style): a line from the same person as the line right above, less
    // than GROUP_MS after it, joins its card (.onc-cont: no name, no badges, see chat.css). Anything between them (a
    // notice, someone else, the pause marker) starts a new card. Worked out whatever the settings are, so switching
    // the style or the grouping needs no reload. When the
    // first line of a group goes away (old lines taken out, faded, removed), the next one shows the name again.
    const GROUP_MS = 60000;

    function joinsPrevious(line, previous) {
        const group = line.dataset.group;
        return !!group && !!previous
            && previous.classList.contains('chat_line') && !previous.classList.contains('on_out')
            && previous.dataset.group === group
            && Number(line.dataset.timestamp) - Number(previous.dataset.timestamp) < GROUP_MS;
    }

    function groupLines(lines) {
        lines.forEach(line => {
            if (line.classList.contains('chat_line'))
                line.classList.toggle('onc-cont', joinsPrevious(line, line.previousElementSibling));
        });
    }

    // After lines went away: only a line that joined the one above can lose its group
    function regroup() {
        groupLines(box.querySelectorAll(':scope > .chat_line.onc-cont'));
    }

    function layoutLines() {
        layoutPending = false;
        const added = [...newLines.children];
        // Paused or reading, the lines in view stay where they are when old ones are taken out at the top
        const anchor = pause === 'live' ? null : firstLineInView();
        const anchorTop = anchor ? anchor.offsetTop : 0;
        const scrollTop = box.scrollTop;
        box.append(newLines);
        groupLines(added);
        added.forEach(fitOversized); // needs the line on the page, to know its font
        let extra = box.children.length - (pinned && pause === 'live' ? MAX_LINES : MAX_LINES_SCROLLED_BACK);
        while (extra-- > 0) {
            let first = box.firstElementChild;
            if (first === marker) {
                // Paused, the marker stays: the oldest unread messages go instead
                if (pause === 'paused' && first.nextElementSibling) {
                    first = first.nextElementSibling;
                    pauseLost = true;
                } else {
                    marker = null;
                }
            }
            first.remove();
        }
        const top = box.firstElementChild;
        if (top && top.classList.contains('onc-cont')) top.classList.remove('onc-cont');
        if (anchor && anchor.isConnected) {
            const wanted = scrollTop + anchor.offsetTop - anchorTop;
            if (Math.abs(box.scrollTop - wanted) > 1) box.scrollTop = wanted;
        }
        if (pause === 'reading') readSetTo = box.scrollTop; // not a move by the person: the slide goes on
        if (pause !== 'live') {
            refreshMarker();
            refreshReadingPill();
        } else if (pinned) scrollToBottom();
        else newMessages.style.display = 'block';
        recordArrivals(added);
    }

    // Emotes load after their line is added and make it taller
    box.addEventListener('load', () => { if (pinned && pause === 'live') scrollToBottom(); }, true);
    window.addEventListener('resize', () => { if (pinned && pause === 'live') scrollToBottom(); });

    // Called by the app (MainWindow.UpdateChatScrollMode), also before this script ran (oncScrollModeWanted)
    window.oncSetScrollMode = function (mode) {
        box.style.overflowY = mode.enabled ? 'auto' : 'hidden';
        scrollBanner.textContent = 'Modo rolagem: use a rodinha do mouse\n' +
            (mode.hotkey ? 'Clique aqui ou aperte ' + mode.hotkey + ' para sair' : 'Clique aqui para sair');
        scrollBanner.style.display = mode.enabled && mode.banner ? 'block' : 'none';
        // A paused chat stays paused when the borders hide (and reads on by itself)
        if (!mode.enabled && pause === 'live') pin();
    };

    // --- Pause ---------------------------------------------------------------------------------------
    // The app's pause button (or its hotkey), for a streamer busy with the game: the messages keep coming (and
    // ringing), only the chat stops moving. A marker goes under the last message wholly on screen ("Chat pausado
    // · 12 mensagens novas"); scrolled back, it stays at the bottom. Continuing brings the messages below into view
    // by themselves, from where the chat is to the newest one: each comes in with a short slide and stays still for
    // the time it takes to read it (still text is easier to read than moving text, and the page is drawn only while
    // it slides). At the newest one the chat follows the new ones again. Pausing while it reads stops it there.
    // The app shows the state on its button (onc:pause-state:paused|reading|live).

    // The automatic speed: a person reads chat at about this many characters a second, plus a moment to find each
    // message and its name; an emote counts as a short word and a GIF as a quick look (so short messages go by
    // faster, long ones slower). settings.resumeSpeed (one-line messages a second) replaces it with a fixed speed.
    const READ_CHARS_PER_SECOND = 25;
    const READ_SECONDS_PER_MESSAGE = 0.3;
    const READ_CHARS_PER_IMAGE = 3;
    const READ_SECONDS_PER_GIF = 1;
    const READ_MIN_LINES_PER_SECOND = 0.4;
    const READ_MAX_LINES_PER_SECOND = 8;
    // Faster than the messages come, or it would never reach the newest one
    const CATCH_UP_FACTOR = 1.5;
    const ARRIVALS_MS = 20000;
    // Messages read faster than this come in together (a busy chat doesn't slide all the time)
    const STEP_MIN_MS = 800;
    // The slide of each step: each frame covers part of the way left (about 170 ms in all), at most 60 frames a second
    const SLIDE_FRAME_MS = 15;
    const SLIDE_TIME_S = 0.045;
    // The wheel moves the chat while it reads: the reading goes on from there a moment later
    const WHEEL_HOLD_MS = 400;

    let pause = 'live';      // 'paused' or 'reading'
    let marker = null;       // the marker of the pause now (older ones are quiet dividers)
    let pauseLost = false;   // so many messages came while paused that the oldest unread ones didn't fit
    let readTimer = 0, readFrame = 0, readTarget = null, readLast = 0, readSetTo = 0;
    let readToTop = false;   // the step shows the beginning of a message taller than the chat (the rest comes next)
    let wheelHoldUntil = 0;
    const arrivals = [];     // [time, height] of the lines added in the last ARRIVALS_MS, for CATCH_UP_FACTOR
    const readingTimes = new WeakMap();

    // While reading: how many messages are still below the screen (a click goes straight to the newest)
    const readingPill = document.createElement('div');
    readingPill.id = 'onc-reading';
    readingPill.className = 'onc-pill';
    readingPill.addEventListener('click', goLive);
    document.body.append(readingPill);

    const timeNow = () => new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const messagesText = (n) => n + (n === 1 ? ' mensagem nova' : ' mensagens novas');

    function firstLineInView() {
        for (const line of box.children)
            if (line.offsetTop + line.offsetHeight > box.scrollTop) return line;
        return null;
    }

    function newMarker() {
        const div = document.createElement('div');
        div.className = 'onc-pause-marker';
        div.dataset.time = timeNow();
        div.innerHTML = '<div class="onc-pause-label"><div class="onc-pause-title"><span class="onc-pause-icon"></span>' +
            '<span class="onc-pause-text"></span><span class="onc-pause-count"></span></div>' +
            '<div class="onc-pause-hint"><span class="onc-when-click"></span><span class="onc-when-no-click"></span></div></div>';
        // With the borders shown the window takes clicks: the marker continues too
        div.addEventListener('click', () => { if (div === marker && pause === 'paused') resume(); });
        return div;
    }

    function refreshMarker() {
        if (!marker) return;
        if (pause !== 'paused') {
            marker.querySelector('.onc-pause-text').textContent = 'Pausado às ' + marker.dataset.time;
            marker.querySelector('.onc-pause-count').textContent = '';
            return;
        }
        let count = 0;
        for (let line = marker.nextElementSibling; line; line = line.nextElementSibling)
            if (line.classList.contains('chat_line')) count++;
        marker.querySelector('.onc-pause-text').textContent = 'Chat pausado';
        marker.querySelector('.onc-pause-count').textContent = count ? ' · ' + (pauseLost ? 'mais de ' : '') + messagesText(count) : '';
        const hotkey = settings.pauseHotkey;
        marker.querySelector('.onc-when-click').textContent = hotkey
            ? 'Clique aqui ou aperte ' + hotkey + ' para continuar' : 'Clique aqui para continuar';
        marker.querySelector('.onc-when-no-click').textContent = hotkey
            ? 'Aperte ' + hotkey + ' para continuar' : 'Para continuar, mostre as bordas e clique aqui';
    }

    function tellPause() {
        postToApp('onc:pause-state:' + pause);
    }

    function pauseChat() {
        if (pause === 'paused') return;
        stopReading();
        if (layoutPending) layoutLines(); // what came in the last moment is on screen already
        // The marker goes before the first line not wholly on screen (at the bottom, after the newest one)
        const bottom = box.scrollTop + box.clientHeight;
        let before = null;
        for (const line of box.children) {
            if (line.offsetTop + line.offsetHeight > bottom + 1) { before = line; break; }
        }
        marker = newMarker();
        box.insertBefore(marker, before);
        pause = 'paused';
        pinned = false;
        pauseLost = false;
        newMessages.style.display = 'none';
        readingPill.style.display = 'none';
        refreshMarker();
        // In view at the bottom (measured in its own place, before it can stick)
        box.scrollTop = Math.max(box.scrollTop, marker.offsetTop + marker.offsetHeight - box.clientHeight);
        marker.classList.add('paused');
        tellPause();
    }

    function resume() {
        if (pause !== 'paused') return;
        if (marker) {
            // Nothing came while paused: no divider left behind
            if (!marker.nextElementSibling) {
                marker.remove();
                marker = null;
            } else {
                marker.classList.replace('paused', 'read');
            }
        }
        pause = 'reading';
        refreshMarker();
        if (box.scrollHeight - box.clientHeight - box.scrollTop <= 1) {
            goLive();
            return;
        }
        tellPause();
        nextStep();
    }

    // The newest message reached (or the pill clicked): the chat follows the new messages again
    function goLive() {
        if (pause === 'live') return;
        stopReading();
        if (pause === 'paused' && marker) marker.classList.replace('paused', 'read');
        pause = 'live';
        refreshMarker();
        readingPill.style.display = 'none';
        pin();
        tellPause();
    }

    function stopReading() {
        clearTimeout(readTimer);
        cancelAnimationFrame(readFrame);
        readTimer = readFrame = 0;
        readTarget = null;
    }

    // The next messages not wholly on screen come in (a short slide); then nothing moves while they are read.
    // Messages read faster than STEP_MIN_MS come in together.
    function nextStep() {
        readTimer = 0;
        if (pause !== 'reading') return;
        if (dragging || performance.now() < wheelHoldUntil) {
            readTimer = setTimeout(nextStep, WHEEL_HOLD_MS / 4);
            return;
        }
        const bottom = box.scrollTop + box.clientHeight;
        let first = null;
        for (const line of box.children) {
            if (line.offsetTop + line.offsetHeight > bottom + 1) { first = line; break; }
        }
        if (!first) {
            goLive();
            return;
        }
        const lineHeight = oneLineHeight();
        const catchUp = arrivalSpeed() * CATCH_UP_FACTOR;
        let seconds = 0;
        readToTop = first.offsetHeight > box.clientHeight && first.offsetTop > box.scrollTop + 1;
        if (readToTop) {
            // Taller than the chat: its beginning (the name) first, for the part of it that fits; the rest in the next step
            readTarget = first;
            seconds = readingSeconds(first, lineHeight, catchUp) * box.clientHeight / first.offsetHeight;
        } else {
            for (let line = first; line; line = line.nextElementSibling) {
                // Never so many together that the first one leaves the top of the chat
                if (line !== first && line.offsetTop + line.offsetHeight - Math.max(first.offsetTop, box.scrollTop) > box.clientHeight) break;
                seconds += readingSeconds(line, lineHeight, catchUp);
                readTarget = line;
                if (seconds * 1000 >= STEP_MIN_MS) break;
            }
        }
        readLast = performance.now();
        readSetTo = box.scrollTop;
        cancelAnimationFrame(readFrame);
        readFrame = requestAnimationFrame(slide);
        readTimer = setTimeout(nextStep, seconds * 1000);
        refreshReadingPill();
    }

    // Each frame covers part of the way left, so the slide slows down at the end
    function slide(now) {
        readFrame = 0;
        if (pause !== 'reading' || !readTarget) return;
        const top = box.scrollTop;
        // The person moved the chat (the wheel, the scroll bar): this slide stops, the reading goes on from there
        if (dragging || now < wheelHoldUntil || Math.abs(top - readSetTo) > 1 || !readTarget.isConnected) {
            readTarget = null;
            return;
        }
        // A screen faster than 60 frames a second doesn't draw the page more often
        if (now - readLast < SLIDE_FRAME_MS) {
            readFrame = requestAnimationFrame(slide);
            return;
        }
        const pixel = 1 / (window.devicePixelRatio || 1);
        const target = Math.min(box.scrollHeight - box.clientHeight, readToTop
            ? readTarget.offsetTop
            : readTarget.offsetTop + readTarget.offsetHeight - box.clientHeight);
        const seconds = Math.max(0, (now - readLast) / 1000);
        readLast = now;
        if (target - top <= pixel) {
            if (target > top) box.scrollTop = target;
            readSetTo = box.scrollTop;
            readTarget = null;
            refreshReadingPill();
            return;
        }
        box.scrollTop = top + Math.max(pixel, (target - top) * (1 - Math.exp(-seconds / SLIDE_TIME_S)));
        readSetTo = box.scrollTop;
        readFrame = requestAnimationFrame(slide);
    }

    // How long a message stays to be read: automatic, by its text (between READ_MIN_LINES_PER_SECOND and
    // READ_MAX_LINES_PER_SECOND), or by its height at the fixed speed; never slower than the chat comes
    function readingSeconds(line, lineHeight, catchUp) {
        const height = line.offsetHeight;
        let seconds = settings.resumeSpeed > 0
            ? height / (settings.resumeSpeed * lineHeight)
            : Math.min(Math.max(readingTime(line), height / (READ_MAX_LINES_PER_SECOND * lineHeight)),
                height / (READ_MIN_LINES_PER_SECOND * lineHeight));
        if (catchUp > 0) seconds = Math.min(seconds, height / catchUp);
        return seconds;
    }

    // The height of a message of one line, with its spacing: a "line" of the fixed speed
    function oneLineHeight() {
        const line = box.querySelector('.chat_line');
        if (!line) return 36;
        const style = getComputedStyle(line);
        const height = (parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.25 || 24)
            + (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
        return height > 0 ? height : 36;
    }

    function readingTime(line) {
        let time = readingTimes.get(line);
        if (time !== undefined) return time;
        if (!line.classList.contains('chat_line')) {
            time = READ_SECONDS_PER_MESSAGE; // the pause markers
        } else {
            const stamp = line.querySelector('.time_stamp');
            const chars = line.textContent.length - (stamp ? stamp.textContent.length : 0);
            const images = line.querySelectorAll('.message img:not(.onc-gif), .onc-notice img').length;
            const gifs = settings.hideGifs ? 0 : line.querySelectorAll('.onc-gif').length;
            time = READ_SECONDS_PER_MESSAGE + (chars + images * READ_CHARS_PER_IMAGE) / READ_CHARS_PER_SECOND
                + gifs * READ_SECONDS_PER_GIF;
        }
        readingTimes.set(line, time);
        return time;
    }

    // How fast the chat comes, paused or not: the height of the lines added in the last ARRIVALS_MS
    function recordArrivals(added) {
        const now = performance.now();
        while (arrivals.length && arrivals[0][0] < now - ARRIVALS_MS) arrivals.shift();
        if (added.length) arrivals.push([now, added.reduce((sum, line) => sum + line.offsetHeight, 0)]);
    }

    // In CSS pixels a second
    function arrivalSpeed() {
        const now = performance.now();
        while (arrivals.length && arrivals[0][0] < now - ARRIVALS_MS) arrivals.shift();
        return arrivals.reduce((sum, arrival) => sum + arrival[1], 0) / (ARRIVALS_MS / 1000);
    }

    function refreshReadingPill() {
        if (pause !== 'reading') return;
        const bottom = box.scrollTop + box.clientHeight;
        let count = 0;
        // The lines of the step coming into view (up to readTarget) aren't counted
        for (let line = box.lastElementChild; line && line !== readTarget && line.offsetTop >= bottom - 1; line = line.previousElementSibling)
            if (line.classList.contains('chat_line')) count++;
        readingPill.textContent = '↓ ' + messagesText(count);
        readingPill.style.display = count ? 'block' : 'none';
        if (!count) return;
        // At the top, under what is already there: the connection pill (while not faded) and the scroll mode banner
        let top = 6;
        for (const above of [viewersBar, pill, scrollBanner]) {
            if (!above.isConnected || above.classList.contains('faded') || getComputedStyle(above).display === 'none') continue;
            const rect = above.getBoundingClientRect();
            if (rect.height) top = Math.max(top, rect.bottom + 4);
        }
        readingPill.style.top = top + 'px';
    }

    if (window.oncScrollModeWanted) window.oncSetScrollMode(window.oncScrollModeWanted);

    // "Apagar mensagens antigas": a line older than settings.fade seconds fades out (not while paused or reading:
    // the unread messages wait to be read)
    setInterval(() => {
        if (!settings.fade || pause !== 'live') return;
        const limit = Date.now() - settings.fade * 1000;
        for (const line of box.children) {
            if (Number(line.dataset.timestamp) > limit) break;
            if (line.classList.contains('on_out')) continue;
            line.classList.add('on_out');
            line.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 400 }).onfinish = () => {
                line.remove();
                regroup();
            };
        }
    }, 1000);

    // --- AutoMod -------------------------------------------------------------------------------------
    // Messages AutoMod held in the open channel, when the connected account owns or moderates it: the app reads them
    // (EventSub) and keeps them in a queue, oldest first (Twitch/AutoModDoCanal.cs), and sends the state here. A card under
    // the chat shows the oldest one ("1 de 3") with why it was held. With the borders shown (the window takes clicks) its
    // buttons approve or deny it (onc:automod:allow|deny:<id>); without, the hint names the app's hotkeys, which act on
    // that same message. The chat above gets shorter while the card is there, so it never covers the newest message.
    // After a decision the card says how it went for a moment, also with the queue empty.

    const AUTOMOD_NOTICE_MS = 2500;
    const automodCard = document.createElement('div');
    automodCard.id = 'onc-automod';
    automodCard.innerHTML = '<div class="onc-automod-title"><span class="onc-automod-icon"></span>' +
        '<span class="onc-automod-text"></span><span class="onc-automod-count"></span></div>' +
        '<div class="onc-automod-body"><div class="onc-automod-message"></div><div class="onc-automod-actions">' +
        '<button class="onc-automod-allow" title="Aprovar">✓</button><button class="onc-automod-deny" title="Recusar">✕</button>' +
        '</div></div><div class="onc-automod-hint"></div><div class="onc-automod-notice"></div>';
    document.body.append(automodCard);
    let automodState = null;
    let automodNoticeTimer = 0;

    automodCard.querySelector('.onc-automod-allow').addEventListener('click', () => decideAutomod('allow'));
    automodCard.querySelector('.onc-automod-deny').addEventListener('click', () => decideAutomod('deny'));

    function decideAutomod(action) {
        const current = automodState && automodState.current;
        if (current) postToApp('onc:automod:' + action + ':' + current.id);
    }

    // The color the person had in the chat (their messages before this one), or one of Twitch's default colors
    function chatColor(login) {
        const lines = box.querySelectorAll(`.chat_line[data-nick="${CSS.escape(login)}"] .nick`);
        const last = lines[lines.length - 1];
        return last && last.style.color ? last.style.color : userColor(login, '');
    }

    function showAutomod() {
        const state = automodState || {};
        const current = state.current;
        const text = automodCard.querySelector('.onc-automod-text');
        const count = automodCard.querySelector('.onc-automod-count');
        const message = automodCard.querySelector('.onc-automod-message');
        const hint = automodCard.querySelector('.onc-automod-hint');
        automodCard.querySelector('.onc-automod-notice').textContent = state.notice || '';
        automodCard.classList.toggle('waiting', !!current);
        automodCard.classList.toggle('shown', !!(current || state.notice));

        message.textContent = '';
        if (current) {
            text.textContent = 'AutoMod segurou' + (current.reason ? ' · ' + current.reason : '');
            count.textContent = state.total > 1 ? ' · 1 de ' + state.total : '';
            const parts = addOtherEmotes(current.parts.map(part => typeof part === 'string'
                ? part : { emote: twitchEmoteUrls(part.emoteId), name: part.name }));
            message.append(buildLine({ login: current.login, name: current.name, color: chatColor(current.login), parts }));
            // Each hotkey in the color of its button (green approves, red denies)
            hint.textContent = '';
            [[state.allowHotkey, 'aprova', 'allow'], [state.denyHotkey, 'recusa', 'deny']].filter(([key]) => key)
                .forEach(([key, verb, kind], i) => {
                    if (i > 0) hint.append(' · ');
                    const part = document.createElement('span');
                    part.className = 'onc-automod-key-' + kind;
                    const keys = document.createElement('span');
                    keys.className = 'onc-automod-key';
                    keys.textContent = key;
                    part.append(keys, ' ' + verb);
                    hint.append(part);
                });
            if (!hint.firstChild) hint.textContent = 'Mostre as bordas para aprovar ou recusar';
        } else {
            text.textContent = 'AutoMod';
            count.textContent = '';
            hint.textContent = '';
        }
        fitAutomod();
    }

    // The chat ends where the cards begin: the AutoMod card at the bottom, the ads card (see "Ads") on top of it
    function fitAutomod() {
        const automodShown = automodCard.classList.contains('shown');
        const adsShown = adsCard.classList.contains('shown');
        const automodHeight = automodShown ? automodCard.offsetHeight + 6 : 0;
        adsCard.style.bottom = (6 + automodHeight) + 'px';
        const cards = automodHeight + (adsShown ? adsCard.offsetHeight + 6 : 0);
        box.style.height = cards ? `calc(100% - ${10 + cards}px)` : '';
        if (pinned && pause === 'live') scrollToBottom();
    }

    // --- Ads ------------------------------------------------------------------------------------------
    // The ads of the connected account's channel, with the Padrão open on it (Twitch/AnunciosDoCanal.cs): the app sends
    // the schedule (times in Unix ms) and this page counts the seconds. A card over the chat, above the AutoMod one,
    // shows up warnMs before the next ad ("Anúncio em 4:32", how long it lasts) and while one runs ("Anúncio rodando",
    // a bar running out), then says it ended for a moment. With the borders shown "Adiar" pushes the ad 5 minutes
    // (onc:ads:snooze) while Twitch gives snoozes; without, the hint names the app's hotkey.

    const adsCard = document.createElement('div');
    adsCard.id = 'onc-ads';
    adsCard.innerHTML = '<div class="onc-ads-row"><span class="onc-ads-icon"></span><span class="onc-ads-text"></span>' +
        '<span class="onc-ads-sub"></span><button class="onc-ads-snooze" title="Adiar o anúncio 5 minutos">Adiar 5 min</button></div>' +
        '<div class="onc-ads-bar"><div></div></div><div class="onc-ads-hint"></div><div class="onc-ads-notice"></div>';
    document.body.append(adsCard);
    let adsState = null;
    let adsNotice = { text: '', until: 0 };
    let adsLastRun = null; // the run the "ended" notice was shown for
    let adsTimer = 0;

    adsCard.querySelector('.onc-ads-snooze').addEventListener('click', () => {
        if (adsState && !adsState.snoozing) postToApp('onc:ads:snooze');
    });

    // 272 s → "4:32"
    function clock(ms) {
        const seconds = Math.max(0, Math.ceil(ms / 1000));
        return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    }

    // 90 → "1 min 30 s"
    function lasting(seconds) {
        const m = Math.floor(seconds / 60), s = seconds % 60;
        return (m ? m + ' min' : '') + (m && s ? ' ' : '') + (s || !m ? s + ' s' : '');
    }

    function hourOf(ms) {
        const d = new Date(ms);
        return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }

    function showAds() {
        const state = adsState;
        const now = Date.now();
        let phase = '';
        if (state && state.runningFrom && now >= state.runningFrom && now < state.runningUntil) phase = 'running';
        // An ad that started in the warning time already was that next one (the schedule only changes later)
        else if (state && state.nextAt && state.nextAt - now <= state.warnMs && now - state.nextAt < state.graceMs
            && !(state.runningFrom && now >= state.runningFrom && state.runningFrom >= state.nextAt - state.warnMs)) phase = 'coming';

        // An ad that ran while the card was on screen: "terminou" for a moment
        if (state && state.runningUntil && now >= state.runningUntil && now - state.runningUntil < state.noticeMs
            && adsLastRun !== state.runningUntil && adsCard.classList.contains('running')) {
            adsLastRun = state.runningUntil;
            adsNotice = { text: 'Anúncio terminou.', until: now + state.noticeMs };
        }
        const notice = now < adsNotice.until ? adsNotice.text : '';

        const text = adsCard.querySelector('.onc-ads-text');
        const sub = adsCard.querySelector('.onc-ads-sub');
        const bar = adsCard.querySelector('.onc-ads-bar > div');
        const hint = adsCard.querySelector('.onc-ads-hint');
        const snooze = adsCard.querySelector('.onc-ads-snooze');
        adsCard.querySelector('.onc-ads-notice').textContent = notice;

        const wasShown = adsCard.classList.contains('shown');
        const wasPhase = adsCard.dataset.phase || '';
        adsCard.classList.toggle('shown', !!(phase || notice));
        adsCard.classList.toggle('coming', phase === 'coming');
        adsCard.classList.toggle('running', phase === 'running');
        adsCard.classList.toggle('soon', phase === 'coming' && state.nextAt - now <= 30000);
        adsCard.dataset.phase = phase;

        if (phase === 'running') {
            text.textContent = 'Anúncio rodando';
            sub.textContent = '· faltam ' + clock(state.runningUntil - now);
            bar.style.width = (100 * (state.runningUntil - now) / (state.runningUntil - state.runningFrom)) + '%';
            hint.textContent = '';
        } else if (phase === 'coming') {
            const left = state.nextAt - now;
            text.textContent = left > 0 ? 'Anúncio em ' + clock(left) : 'Anúncio começando…';
            sub.textContent = state.duration ? '· dura ' + lasting(state.duration) : '';
            bar.style.width = (100 * Math.max(0, left) / state.warnMs) + '%';
            snooze.disabled = !!state.snoozing || !state.snoozes;
            snooze.style.display = state.snoozes ? '' : 'none';
            snooze.textContent = state.snoozing ? 'Adiando…' : 'Adiar 5 min';
            // How many snoozes are left; with none, when Twitch gives another
            const snoozesText = state.snoozes === 1 ? '1 adiamento sobrando'
                : state.snoozes > 1 ? state.snoozes + ' adiamentos sobrando'
                : 'Sem adiamentos' + (state.snoozeRefreshAt ? ' até ' + hourOf(state.snoozeRefreshAt) : '');
            hint.textContent = '';
            if (state.snoozes && state.hotkey) {
                const keys = document.createElement('span');
                keys.className = 'onc-automod-key';
                keys.textContent = state.hotkey;
                const part = document.createElement('span');
                part.className = 'onc-ads-hotkey';
                part.append(keys, ' adia 5 min · ');
                hint.append(part);
            }
            hint.append(snoozesText);
        }
        if (wasShown !== adsCard.classList.contains('shown') || wasPhase !== phase) fitAutomod();

        // On screen, count the seconds; off it, wake up when it has to appear (at most a minute away, so a changed
        // clock never leaves it asleep)
        clearTimeout(adsTimer);
        if (phase || notice) {
            adsTimer = setTimeout(showAds, 250);
        } else if (state) {
            const next = [state.nextAt && state.nextAt - state.warnMs, state.runningFrom].filter(t => t && t > now);
            if (next.length) adsTimer = setTimeout(showAds, Math.max(250, Math.min(60000, Math.min(...next) - now)));
        }
    }

    new ResizeObserver(fitAutomod).observe(automodCard);
    new ResizeObserver(fitAutomod).observe(adsCard);

    // --- YouTube (Chat Multiplataforma) -------------------------------------------------------------
    // The app reads the chat of a YouTube live (YouTube/LeitorDoYouTube.cs) and sends each message here
    // (ContratoComAPagina.AdicionarDoYouTube). It goes through the same filters and sound as the Twitch ones: the
    // filter lists hold the YouTube @ (without the @), the owner counts as the broadcaster and moderators as Mods.

    // The name colors YouTube itself uses for the owner, moderators and members
    const YOUTUBE_ROLE_COLORS = { owner: '#FFD600', moderator: '#5E84F1', member: '#2BA640' };
    const YOUTUBE_ROLE_BADGES = { owner: 'broadcaster/1', moderator: 'moderator/1' };

    // YouTube and TikTok have no name colors: one of the default colors from the whole name (the first letter alone
    // gives the same color to everyone named alike, and YouTube names are often alike)
    function colorFromName(login) {
        let hash = 0;
        for (const c of login) hash = (hash * 31 + c.codePointAt(0)) >>> 0;
        return DEFAULT_COLORS[hash % DEFAULT_COLORS.length];
    }

    function onYouTubeMessage(m) {
        const login = String(m.login || m.name || '').toLowerCase();
        if (m.notice && !settings.youTubeNotices) return;
        // A Super Chat or a notice is never a command
        const command = !m.superchat && !m.notice && isCommand(commandText(m.parts));
        // A bot by its name: YouTube marks no bots (see "Bots")
        if (settings.hideBots && (command || (!m.superchat && !m.notice && /bot$/.test(login)))) return;

        showLine({
            id: 'yt-' + m.id,
            platform: 'youtube',
            login,
            name: m.name || login,
            color: userColor(login || '?', YOUTUBE_ROLE_COLORS[m.role] || colorFromName(login)),
            action: false,
            bot: !m.superchat && !m.notice && /bot$/.test(login),
            command,
            parts: m.parts || [],
            superchat: m.superchat || null,
            notice: m.notice || ''
        }, YOUTUBE_ROLE_BADGES[m.role] || '', '');
    }

    // --- TikTok (Chat Multiplataforma) --------------------------------------------------------------
    // The app reads the chat of a TikTok live (TikTok/LeitorDoTikTok.cs) and sends each message here
    // (ContratoComAPagina.AdicionarDoTikTok), like the YouTube ones: same filters and sound, the filter lists hold the
    // TikTok @ (without the @), the owner counts as the broadcaster and moderators as Mods. TikTok has no name colors.

    const TIKTOK_ROLE_BADGES = { owner: 'broadcaster/1', moderator: 'moderator/1' };
    // The switch of each kind of TikTok notice, in the settings
    const TIKTOK_NOTICES = { gift: 'tiktokGifts', follow: 'tiktokFollows', share: 'tiktokShares', superfan: 'tiktokSuperFans' };

    function onTikTokMessage(m) {
        const login = String(m.login || m.name || '').toLowerCase();
        // A notice (gift, follow, share, Super Fan) has its own switch each (TIKTOK_NOTICES), and is never a command
        if (m.kind && !settings[TIKTOK_NOTICES[m.kind]]) return;
        const command = !m.kind && isCommand(commandText(m.parts));
        // A bot by its name: TikTok marks no bots (see "Bots")
        if (settings.hideBots && (command || (!m.kind && /bot$/.test(login)))) return;

        showLine({
            id: 'tt-' + m.id,
            platform: 'tiktok',
            kind: m.kind || '',
            login,
            name: m.name || login,
            color: userColor(login || '?', colorFromName(login)),
            action: false,
            bot: !m.kind && /bot$/.test(login),
            command,
            parts: withTikTokEmojis(m.parts || []),
            notice: m.notice || ''
        }, TIKTOK_ROLE_BADGES[m.role] || '', (m.badges || []).map(b => b && b.src ? tiktokBadgeId(b) : '').filter(Boolean).join(','));
    }

    // TikTok's emojis: its site turns "[thanks]", "[wow]"... into pictures it carries in its own code; the app reads
    // them from there (TikTok/EmojisDoTikTok.cs) and sends them here (tiktokEmojis). A name not on the list stays text.
    let tiktokEmojiList = null; // { name: data URI }
    let tiktokEmojiPattern = null;

    function setTikTokEmojis(list) {
        const valid = {};
        Object.entries(list || {}).forEach(([name, src]) => {
            if (/^\w+$/.test(name) && /^data:image\/(png|webp|gif|jpeg);base64,/.test(String(src))) valid[name] = String(src);
        });
        const names = Object.keys(valid);
        tiktokEmojiList = names.length ? valid : null;
        tiktokEmojiPattern = names.length ? new RegExp('\\[(' + names.join('|') + ')\\]', 'g') : null;
    }

    function withTikTokEmojis(parts) {
        if (!tiktokEmojiPattern) return parts;
        return parts.flatMap(part => {
            if (typeof part !== 'string') return [part];
            return part.split(tiktokEmojiPattern).map((piece, i) =>
                i % 2 === 1 ? { emote: { src: tiktokEmojiList[piece] }, name: '[' + piece + ']' } : piece).filter(piece => piece !== '');
        });
    }

    // TikTok's badges (the app reads them, TikTok/QuadrosDoTikTok.cs): a small pill with the icon, a text ("Nº 1" of the
    // top gifters, the level's number) and TikTok's background color, as on its site. Kept by a number like Kick's
    // pictures: the badges of a line are a text ("ttbadge/0,ttbadge/3", see fillBadges).
    const tiktokBadges = [];
    const tiktokBadgeIds = new Map();

    function tiktokBadgeId(b) {
        const badge = { src: String(b.src), text: String(b.text || ''), color: String(b.color || '') };
        const key = badge.src + '|' + badge.text + '|' + badge.color;
        let id = tiktokBadgeIds.get(key);
        if (id === undefined) {
            id = tiktokBadges.push(badge) - 1;
            tiktokBadgeIds.set(key, id);
        }
        return 'ttbadge/' + id;
    }

    function tiktokBadge(id) {
        const badge = tiktokBadges[Number(id)];
        if (!badge) return null;
        const pill = document.createElement('span');
        pill.className = 'onc-tt-badge';
        if (badge.color) pill.style.backgroundColor = badge.color;
        const icon = document.createElement('img');
        icon.src = badge.src;
        icon.alt = '';
        pill.append(icon);
        if (badge.text) pill.append(Object.assign(document.createElement('span'), { textContent: badge.text }));
        return pill;
    }

    // --- Kick (Chat Multiplataforma) ----------------------------------------------------------------
    // The app reads the chat of a Kick channel (Kick/LeitorDaKick.cs) and sends each message here
    // (ContratoComAPagina.AdicionarDaKick), with the emotes already as parts and the badges in the order of Kick's site:
    // "moderator/1" (a Twitch badge picture) or { src, name } (a Kick picture: the new global badges, the channel's
    // subscriber badge). The same filters and sound as the Twitch ones: the filter lists hold the Kick name, the
    // broadcaster, moderators and VIPs count for the filters.

    const KICK_ROLES = { broadcaster: 'broadcaster/1', moderator: 'moderator/1', vip: 'vip/1' };
    // Kick's badge pictures, by a number: the badges of a line are a text ("kickimg/3,moderator/1", see fillBadges)
    const kickImages = [];
    const kickImageIds = new Map();

    function kickImage(src, name) {
        let id = kickImageIds.get(src);
        if (id === undefined) {
            id = kickImages.push({ src, name: String(name || '') }) - 1;
            kickImageIds.set(src, id);
        }
        return 'kickimg/' + id;
    }

    function kickBadge(id) {
        const badge = kickImages[Number(id)];
        if (!badge) return null;
        const img = document.createElement('img');
        img.src = badge.src;
        img.title = badge.name;
        return img;
    }

    function onKickMessage(m) {
        const login = String(m.login || '').toLowerCase();
        if (!login) return;
        const command = isCommand(commandText(m.parts));
        // A bot by its name: Kick marks no bots (see "Bots")
        if (settings.hideBots && (command || /bot$/.test(login))) return;

        const roles = (m.roles || []).map(role => KICK_ROLES[role]).filter(Boolean);
        const shown = (m.badges || []).map(b => typeof b === 'string' ? b : b && b.src ? kickImage(b.src, b.name) : '').filter(Boolean);
        showLine({
            id: 'kick-' + m.id,
            platform: 'kick',
            login,
            name: m.name || login,
            color: userColor(login, m.color),
            action: false,
            bot: /bot$/.test(login),
            command,
            parts: m.parts || []
        }, roles.join(','), shown.join(','));
    }

    // The Chat Multiplataforma was switched on or off while the chat is open: the pill tells the new way
    function refreshPill() {
        if (settings.multiplatform) {
            if (state) platformStates.twitch = state === 'unavailable' ? 'notfound' : state === 'disconnected' ? 'failed' : state;
            multiPillText = '';
            multiSettled = false; // just switched on: tell how the chats are once
            showMultiPill();
        } else if (channel && state) {
            showPill(state, stateTexts[state], state === 'connected' ? 4000 : 0);
        } else {
            pill.remove();
        }
    }

    // The platform icons only while the Chat Multiplataforma is on (also on the lines already shown)
    function showPlatforms() {
        document.body.classList.toggle('onc-multi', !!settings.multiplatform);
    }

    // --- Used by the app -----------------------------------------------------------------------------

    window.oncChat = {
        start(newSettings) {
            Object.assign(settings, newSettings);
            showOrHideGifs();
            showPlatforms();
            if (started) return;
            started = true;
            if (channel) connect();
        },

        // Settings saved while the chat is open (see MainWindow.LiveSettings.cs)
        apply(newSettings) {
            Object.assign(settings, newSettings);
            showOrHideGifs();
            showPlatforms();
            if (settings.hideOtherChannels) removeLines('.onc-other-channel');
            // A notice switched off goes away from the screen too
            if (!settings.twitchNotices) removeLines('.onc-notice-twitch');
            if (!settings.youTubeNotices) removeLines('.onc-notice-youtube');
            Object.entries(TIKTOK_NOTICES).forEach(([kind, option]) => {
                if (!settings[option]) removeLines('.onc-tiktok-' + kind);
            });
            if (!settings.multiplatform) removeLines('.chat_line[data-id^="yt-"], .chat_line[data-id^="kick-"], .chat_line[data-id^="tt-"]');
            const wasMultiplatform = pill.classList.contains('multi');
            if (wasMultiplatform !== !!settings.multiplatform) refreshPill();
            refreshMarker(); // the pause hotkey may be another one
        },

        // The app's pause button and hotkey: pauses, or continues a paused chat (see "Pause"). The new state:
        // 'paused', 'reading' or 'live' (also sent to the app as onc:pause-state:...)
        // "Mensagens de teste" (aba Overlay): lines built like the real ones (badges, an emote, a sub, a Super Chat, a
        // TikTok gift, each platform's icon) that go only to the overlay, never to this chat. The other platforms only
        // with the Chat Multiplataforma on. False when the overlay is off.
        overlayTest() {
            if (!settings.overlay) return false;
            const kappa = { emote: { src: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/1.0',
                srcset: 'https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/2.0 2x, https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/3.0 4x' }, name: 'Kappa' };
            const samples = [
                { login: 'viewer1', color: '#FF7F50', badges: 'subscriber/0', firstMessage: true, parts: ['boa noite, chat! cheguei agora'] },
                { login: 'viewer2', color: '#1E90FF', badges: 'moderator/1,subscriber/0', parts: ['que jogada absurda ', kappa],
                    reply: { id: '', name: 'viewer1', body: 'boa noite, chat! cheguei agora' } },
                { login: 'viewer3', color: '#9ACD32', badges: 'subscriber/0', kind: 'resub',
                    notice: ['se inscreveu! A inscrição completou ', { value: '6' }, ' meses!'], parts: ['bora que hoje tem vitória'] }
            ];
            if (settings.multiplatform) {
                samples.push(
                    { platform: 'youtube', login: 'viewer4', color: '#2BA640', superchat: { amount: 'R$ 10,00', color: '#1DE9B6' },
                        parts: ['salve do YouTube! a live tá com o som ótimo hoje'] },
                    { platform: 'kick', login: 'viewer5', color: '#53FC18', badges: 'vip/1', parts: ['essa música de fundo é qual?'] },
                    { platform: 'tiktok', kind: 'gift', login: 'viewer6', color: '#FE2C55', notice: ['enviou ', { value: 'Rosa' }], parts: [] });
            }
            samples.forEach((sample, i) => {
                const line = buildLine(Object.assign({ id: 'teste-' + Date.now() + '-' + i, name: sample.login, action: false }, sample));
                postToApp('onc:overlay:' + JSON.stringify({ t: 'test', html: line.outerHTML }));
            });
            return true;
        },

        togglePause() {
            if (pause === 'paused') resume();
            else pauseChat();
            return pause;
        },

        // A notice of the app in the status pill (only this chat, never the overlay): once, it fades after a while
        appNotice(text) {
            multiPillText = '';
            showPill('disconnected multi', String(text || ''), 15000);
        },

        // "Mostrar viewers" without the borders: { items: [{ platform, text }], total } or null (see "Viewers")
        viewers(viewers) {
            showViewers(viewers);
        },

        // Chat Multiplataforma: how the YouTube, the Kick or the TikTok reading is (the app reads them): connecting,
        // connected, waiting, failed, notfound or off
        platformState(platform, newState) {
            setPlatformState(platform, newState);
        },

        // A message of the YouTube chat (Chat Multiplataforma)
        addYouTube(message) {
            if (!started || !settings.multiplatform) return;
            onYouTubeMessage(message);
        },

        // A message of the Kick chat (Chat Multiplataforma)
        addKick(message) {
            if (!started || !settings.multiplatform) return;
            onKickMessage(message);
        },

        // A Kick moderator deleted a message ({ id }), banned someone ({ login }: their messages go) or cleared the
        // chat ({ all: true })
        removeKick(what) {
            if (!what) return;
            if (what.all) removeLines('.chat_line[data-id^="kick-"]');
            else if (what.id) deleteLines(`.chat_line[data-id="${CSS.escape('kick-' + what.id)}"]`);
            else if (what.login) deleteLines(`.chat_line[data-id^="kick-"][data-nick="${CSS.escape(String(what.login).toLowerCase())}"]`);
        },

        // TikTok's emojis ({ name: data URI }), read by the app from TikTok's site
        tiktokEmojis(list) {
            setTikTokEmojis(list);
        },

        // A message of the TikTok chat (Chat Multiplataforma)
        addTikTok(message) {
            if (!started || !settings.multiplatform) return;
            onTikTokMessage(message);
        },

        // A TikTok moderator deleted messages: by their ids and by the @ of who sent them
        removeTikTok(ids, logins) {
            (ids || []).forEach(id => deleteLines(`.chat_line[data-id="${CSS.escape('tt-' + id)}"]`));
            (logins || []).forEach(login => deleteLines(`.chat_line[data-id^="tt-"][data-nick="${CSS.escape(String(login).toLowerCase())}"]`));
        },

        // A line from the app in the user's color, like a /me message (channel point redemptions). The same text
        // already shown as a chat message is taken out (see "Redemptions").
        addAction(name, color, text) {
            const login = name.toLowerCase();
            const reward = { by: login, text: text.trim() };
            const chatMessage = unpairedRewardLine(reward, false);
            // The line takes the chat message's id: a moderator deleting the message deletes it too
            const id = chatMessage && chatMessage.dataset.id || undefined;
            if (chatMessage) {
                chatMessage.remove();
                regroup();
                if (chatMessage.dataset.id) toOverlay({ t: 'remove', selector: `.chat_line[data-id="${CSS.escape(chatMessage.dataset.id)}"]` });
                reward.paired = true;
            }
            showLine({ id, login, name, color: userColor(login, color), action: true, redemption: true, reward, parts: addOtherEmotes([text]) }, '');
        },

        // The AutoMod queue (see "AutoMod"): { current: { id, login, name, parts, reason } or null, total, allowHotkey,
        // denyHotkey, notice }. The notice (how the last decision went) shows for a moment.
        automod(state) {
            automodState = state;
            clearTimeout(automodNoticeTimer);
            if (state && state.notice) {
                automodNoticeTimer = setTimeout(() => {
                    if (automodState === state) {
                        automodState = Object.assign({}, state, { notice: '' });
                        showAutomod();
                    }
                }, AUTOMOD_NOTICE_MS);
            }
            showAutomod();
        },

        // Moderation (see "Moderation"): { can, owner, self }. Without it, the bar goes away
        moderation(state) {
            moderation = Object.assign({ can: false, owner: false, self: '' }, state || {});
            if (!moderation.can) hideModBar();
        },

        // How a moderation request went: in the status pill, green when it worked
        moderationNotice(text, ok) {
            multiPillText = '';
            showPill((ok ? 'connected' : 'disconnected') + ' multi', String(text || ''), ok ? 4000 : 10000);
        },

        // The ads of the account's channel (see "Ads"): { nextAt, duration, snoozes, snoozeRefreshAt, runningFrom,
        // runningUntil (Unix ms or null), snoozing, warnMs, graceMs, hotkey, notice, noticeMs }, or null (the card goes).
        // The notice (how a snooze went) shows for a moment.
        ads(state) {
            adsState = state;
            if (state && state.notice) adsNotice = { text: state.notice, until: Date.now() + state.noticeMs };
            else if (!state) adsNotice = { text: '', until: 0 };
            showAds();
        },

        // For the app's watchdog: "open:<ms since Twitch last sent something>" or the state
        health() {
            if (!started) return 'missing';
            if (!channel) return 'open:0'; // without Twitch there is nothing to watch
            if (socket && socket.readyState === WebSocket.OPEN) return 'open:' + (Date.now() - lastData);
            return 'disconnected';
        }
    };
})();
