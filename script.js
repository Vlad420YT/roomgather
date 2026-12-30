function safeParse(key, fallback) {
    try {
        const value = JSON.parse(localStorage.getItem(key));
        return value ?? fallback;
    } catch (error) {
        return fallback;
    }
}

let messages = safeParse('roomgather_messages', []);
let nextId = messages.length > 0 ? Math.max(...messages.map(m => m.id)) + 1 : 1;
let currentSearchTerm = '';
// ---------- Multi-message selection state ----------
let selectionMode = false;
let selectedMessageIds = new Set();
let pendingBatchDelete = false;
let unreadCount = 0;
let isUserScrolledUp = false;
let lastSeenMessageCount = messages.length;

window.toggleSpoiler = function(id, element) {
    const isRevealed = element.classList.toggle('revealed');
    element.setAttribute('aria-expanded', isRevealed);
    localStorage.setItem(`rg_spoiler_${id}`, isRevealed);
};

// ---------- Settings ----------
let settings = safeParse('roomgather_settings', { fontSize: 15, enterToSend: false });

function saveSettings() {
    localStorage.setItem('roomgather_settings', JSON.stringify(settings));
}

// Reaction availability is now controlled per message, not globally.
if (Object.prototype.hasOwnProperty.call(settings, 'reactionsEnabled')) {
    delete settings.reactionsEnabled;
    saveSettings();
}

function applyFontSize() {
    document.documentElement.style.setProperty('--chat-font-size', settings.fontSize + 'px');
    document.querySelectorAll('.message').forEach(msg => {
        msg.style.fontSize = settings.fontSize + 'px';
    });
}

document.addEventListener('contextmenu', (e) => { e.preventDefault(); return false; });
// ---------- Prevent text selection ----------
// Allow selection inside inputs, textareas, and revealed spoilers.
document.addEventListener('selectstart', function(e) {
    if (
        e.target.closest('input, textarea, .spoiler.revealed, .msg-text-body, .quote-preview-text, .quote-selectable-text, .quote-indicator-content, .message-quote-preview')
    ) {
        return;
    }

    e.preventDefault();
});

function saveMessages() {
    localStorage.setItem('roomgather_messages', JSON.stringify(messages));
}

function getCurrentFullTimestamp() {
    const now = new Date();
    const hours = now.getHours().toString().padStart(2, '0');
    const minutes = now.getMinutes().toString().padStart(2, '0');
    return { fullDate: now.toISOString(), time: `${hours}:${minutes}` };
}

function formatMessageDate(fullDate, time) {
    const msgDate = new Date(fullDate);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const msgDay = new Date(msgDate.getFullYear(), msgDate.getMonth(), msgDate.getDate());
    if (msgDay.getTime() === today.getTime()) return time;
    if (msgDay.getTime() === yesterday.getTime()) return `Yesterday, ${time}`;
    if (msgDate.getFullYear() === now.getFullYear()) {
        const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        return `${months[msgDate.getMonth()]} ${msgDate.getDate()}, ${time}`;
    }
    return `${msgDate.getMonth()+1}/${msgDate.getDate()}/${msgDate.getFullYear()}, ${time}`;
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function applyFormatting(text, msgId = 'global') {
    let result = text.replace(/:([a-zA-Z0-9_]+):/g, match =>
        match.replace(/_/g, '\uE000')
    );

    const protectedItems = [];
    let spoilerIndex = 0;

    function protect(html) {
        const token = `\uE100${protectedItems.length}\uE101`;
        protectedItems.push(html);
        return token;
    }

    function formatInline(line) {
        // Turn Markdown links and plain URLs into safe clickable anchors.
        // Only http(s) destinations are allowed; labels/URLs are already HTML-escaped.
        line = line.replace(/\[([^\]]+)\]\(((?:https?:\/\/|www\.)[^\s<>"']+)\)/gi,
            (match, label, rawUrl) => {
                const href = /^www\./i.test(rawUrl) ? `https://${rawUrl}` : rawUrl;
                return protect(
                    `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
                );
            }
        );

        // Handle inline blockquotes (e.g. "Some text > a quote").
        // The ">" must come after a space, so "->", "=>", ">=" and ">:(" stay plain text.
        // The quote runs to the end of the line and is styled by .inline-blockquote in the CSS.
        line = line.replace(/^(.*?\S)\s+&gt;(?![=:;_]|&gt;)\s*(\S.*)$/, (match, before, after) => {
            return `${before} <span class="inline-blockquote">${after}</span>`;
        });

        // Auto-link bare URLs, leaving trailing sentence punctuation outside the link.
        line = line.replace(/(https?:\/\/[^\s<>"']+|www\.[^\s<>"']+)/gi, (match) => {
            let url = match;
            let trailing = '';
            while (/[.,!?;:)\]}]$/.test(url)) {
                trailing = url.slice(-1) + trailing;
                url = url.slice(0, -1);
            }
            if (!url) return match;
            const href = /^www\./i.test(url) ? `https://${url}` : url;
            return protect(
                `<a href="${href}" target="_blank" rel="noopener noreferrer">${url}</a>`
            ) + trailing;
        });

        return line
            .replace(/==([^=\n]+?)==/g, '<mark class="inline-highlight">$1</mark>')
            .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
            .replace(/(^|[^A-Za-z0-9_])_(?=\S)([^_]*?\S)_(?![A-Za-z0-9])/g, '$1<u>$2</u>')
            .replace(/~(.*?)~/g, '<del>$1</del>')
            .replace(/\*(.*?)\*/g, '<em>$1</em>');
    }

    function formatDocument(source) {
        let content = source;

        // 1. Protect inline code.
        content = content.replace(/`([\s\S]*?)`/g, (match, code) => {
            return protect(
                `<code class="inline-code">${code}</code>`
            );
        });

        // 2. Format spoilers, including their Markdown content.
        content = content.replace(/\|\|([\s\S]*?)\|\|/g, (match, spoilerContent) => {
            const id = `spoiler-${msgId}-${spoilerIndex++}`;

            let isRevealed = false;

            try {
                isRevealed =
                    localStorage.getItem(`rg_spoiler_${id}`) === 'true';
            } catch (error) {
                // Continue without saved spoiler state.
            }

            const containsBlock =
                /(?:^|\n)\s*(?:[-*]\s+|\d+\.\s+|&gt;\s?)/.test(spoilerContent);

            // Format Markdown inside the spoiler before wrapping it.
            const formattedContent = formatDocument(spoilerContent);

            const tag = containsBlock ? 'div' : 'span';
            const blockClass = containsBlock ? ' spoiler-block' : '';

            return protect(
                `<${tag} class="spoiler${blockClass}${isRevealed ? ' revealed' : ''}"
                    id="${id}"
                    role="button"
                    tabindex="0"
                    aria-expanded="${isRevealed}"
                    onclick="toggleSpoiler('${id}', this)"
                    onkeydown="if(event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        toggleSpoiler('${id}', this);
                    }">${formattedContent}</${tag}>`
            );
        });

        // 3. Process lists and blockquotes.
        const lines = content.split('\n');

        let html = '';
        let inList = false;
        let listType = '';
        let inBlockquote = false;
        let blockquoteLines = [];

        function closeList() {
            if (inList) {
                html += `</${listType}>`;
                inList = false;
                listType = '';
            }
        }

        function closeBlockquote() {
            if (inBlockquote) {
                html += `<blockquote>${blockquoteLines
                    .map(formatInline)
                    .join('<br>')}</blockquote><br>`;

                inBlockquote = false;
                blockquoteLines = [];
            }
        }

        for (const line of lines) {
            const ulMatch = line.match(/^\s*[-*]\s+(.*)/);
            const olMatch = line.match(/^\s*\d+\.\s+(.*)/);
            const bqMatch = line.match(/^\s*&gt; ?(.*)/);   // allow leading spaces before >

            // Blockquotes.
            if (bqMatch) {
                closeList();
                inBlockquote = true;
                blockquoteLines.push(bqMatch[1]);
                continue;
            }

            closeBlockquote();

            // Unordered lists.
            if (ulMatch) {
                if (inList && listType !== 'ul') {
                    closeList();
                }

                if (!inList) {
                    html += '<ul>';
                    listType = 'ul';
                    inList = true;
                }

                html += `<li>${formatInline(ulMatch[1])}</li>`;
            }

            // Ordered lists.
            else if (olMatch) {
                if (inList && listType !== 'ol') {
                    closeList();
                }

                if (!inList) {
                    html += '<ol>';
                    listType = 'ol';
                    inList = true;
                }

                html += `<li>${formatInline(olMatch[1])}</li>`;
            }

            // Ordinary text.
            else {
                closeList();

                if (line.trim() === '') {
                    html += '<br>';
                } else {
                    html += formatInline(line) + '<br>';
                }
            }
        }

        closeBlockquote();
        closeList();

        // Remove unnecessary trailing line breaks.
        html = html.replace(/(?:<br>)+$/, '');

        return html;
    }

    // 4. Format the complete message.
    result = formatDocument(result);

    // 5. Restore protected HTML.
    // Repeat, because protected items (e.g. spoilers) can contain other tokens (e.g. inline code).
    const tokenPattern = /\uE100(\d+)\uE101/g;
    for (let pass = 0; pass < 10 && tokenPattern.test(result); pass++) {
        tokenPattern.lastIndex = 0;
        result = result.replace(tokenPattern, (match, index) => {
            return protectedItems[Number(index)] ?? '';
        });
        tokenPattern.lastIndex = 0;
    }

    // 6. Restore underscores in emoji shortcodes.
    result = result.replace(/\uE000/g, '_');

    return result;
}

function normalizeEmojiShortcodes(text) {
    const map = {
        '🙂': ':slight_smile:',
        '☺️': ':relaxed:',
        '☹️': ':frowning:',
        '💀': ':skull:',
        '☠️': ':crossbones:',
        '✌️': ':v:',
        '☝️': ':index_up:',
        '✍️': ':writing:',
        '☀️': ':sun:',
        '☁️': ':cloud:',
        '☂️': ':umbrella:',
        '❄️': ':snowflake:',
        '☃️': ':snowman_winter:',
        '⛄️': ':snowman:',
        '☄️': ':comet:',
        '♠️': ':spades:',
        '♥️': ':hearts:',
        '♦️': ':diamonds:',
        '♣️': ':clubs:',
        '♟️': ':chess:',
        '♨️': ':hotsprings:',
        '✈️': ':airplane:',
        '☎️': ':telephone:',
        '⌨️': ':keyboard:',
        '✉️': ':mail:',
        '✏️': ':pencil:',
        '✒️': ':nib:',
        '✂️': ':scissors:',
        '⌛️': ':hourglass:',
        '⏳️': ':waiting:',
        '⌚️': ':watch:',
        '❣️': ':heart_exclamation:',
        '❤️': ':heart:'
    };
    let result = text;
    for (const [unicode, shortcode] of Object.entries(map)) {
        result = result.replaceAll(unicode, shortcode);
    }
    return result;
}

// ---------- Custom emoji rendering ----------
let renderCustomEmojis = (text) => text;

function renderMessageHtml(text, scopeId) {
    return renderCustomEmojis(applyFormatting(escapeHtml(text || ''), scopeId));
}


// ---------- Reply state ----------
let pendingReply = null;
let pendingQuote = null; // { id, text, quoteStart, quoteEnd }
let draftQuoteSource = null; // { id, rawText, quoteStart, quoteEnd }

function renderQuoteRichHtml(text, msgId) {
    const escaped = escapeHtml(String(text || ''));
    const formatted = applyFormatting(escaped, msgId);
    return renderCustomEmojis(formatted);
}

function openQuoteBar(messageId, quoteText, quoteStart = null, quoteEnd = null) {
    const bar = document.getElementById('quoteBar');
    const target = document.getElementById('quoteSelectableText');
    if (!bar || !target) return;

    const cleanText = String(quoteText || '').trim();
    draftQuoteSource = {
        id: messageId,
        rawText: cleanText,
        ...(Number.isInteger(quoteStart) && Number.isInteger(quoteEnd) ? { quoteStart, quoteEnd } : {})
    };
    target.innerHTML = renderQuoteRichHtml(cleanText, messageId);
    bar.style.display = 'flex';

    const input = document.getElementById('messageInput');
    if (input) input.focus();
}

function getQuoteBarSelectionText() {
    const target = document.getElementById('quoteSelectableText');
    const sel = window.getSelection();
    if (!target || !sel || sel.isCollapsed) return '';
    const range = sel.getRangeAt(0);
    if (!target.contains(range.startContainer) || !target.contains(range.endContainer)) return '';
    return sel.toString().trim();
}

function confirmQuoteBar() {
    if (!draftQuoteSource) return;
    const chosen = getQuoteBarSelectionText() || draftQuoteSource.rawText;
    const normalized = normalizeEmojiShortcodes(chosen);

    pendingQuote = {
        id: draftQuoteSource.id,
        text: normalized,
        ...(Number.isInteger(draftQuoteSource.quoteStart) && Number.isInteger(draftQuoteSource.quoteEnd)
            ? { quoteStart: draftQuoteSource.quoteStart, quoteEnd: draftQuoteSource.quoteEnd }
            : {})
    };

    const indicator = document.getElementById('quoteIndicator');
    const preview = document.getElementById('quotePreviewText');
    if (indicator && preview) {
        preview.innerHTML = `"${renderQuoteRichHtml(normalized, pendingQuote.id)}"`;
        indicator.style.display = 'flex';
    }

    const bar = document.getElementById('quoteBar');
    if (bar) bar.style.display = 'none';
    draftQuoteSource = null;
    document.getElementById('messageInput')?.focus();
}

function cancelQuoteMaking(e) {
    if (e) {
        e.preventDefault();
        e.stopPropagation();
    }
    const bar = document.getElementById('quoteBar');
    const selEl = document.getElementById('quoteSelectableText');
    if (bar) bar.style.display = 'none';
    if (selEl) selEl.innerHTML = '';
    draftQuoteSource = null;
}

function cancelQuote(e) {
    if (e) {
        e.preventDefault();
        e.stopPropagation();
    }
    cancelQuoteMaking(e);
    const ind = document.getElementById('quoteIndicator');
    const textEl = document.getElementById('quotePreviewText');
    if (ind) ind.style.display = 'none';
    if (textEl) textEl.innerHTML = '';
    pendingQuote = null;
}

['#confirmQuoteBtn'].forEach(sel => {
    const el = document.querySelector(sel);
    if (el) el.addEventListener('click', confirmQuoteBar);
});

const cancelQuoteMakingBtn = document.getElementById('cancelQuoteBtn');
if (cancelQuoteMakingBtn) {
    cancelQuoteMakingBtn.addEventListener('click', cancelQuoteMaking);
}

const clearQuoteIndBtn = document.getElementById('clearQuoteIndicatorBtn');
if (clearQuoteIndBtn) {
    clearQuoteIndBtn.addEventListener('click', cancelQuote);
}

function buildReplyPreviewHtml(text, msgId) {
    const lines = String(text || '')
        .split('\n')
        .map(line => line.trim())
        .filter(line => line !== '');

    if (lines.length === 0) return '';

    let first = lines[0];
    let hasMore = lines.length > 1;

    if (first.length > 300) {
        first = first.slice(0, 300);
        hasMore = true;
    }

    if ((first.match(/`/g) || []).length % 2) first += '`';
    if ((first.match(/\|\|/g) || []).length % 2) first += '||';

    let kind = 'text';
    let marker = '';
    let body = first;

    let match;
    if ((match = first.match(/^>\s?(.*)$/))) {
        kind = 'quote';
        body = match[1];
    } else if ((match = first.match(/^[-*]\s+(.*)$/))) {
        kind = 'list';
        marker = '\u25AA ';
        body = match[1];
    } else if ((match = first.match(/^(\d+)\.\s+(.*)$/))) {
        kind = 'list';
        marker = match[1] + '. ';
        body = match[2];
    }

    if (/^([-*]\s|\d+\.\s|>)/.test(body)) body = '\u200B' + body;

    let html = renderCustomEmojis(applyFormatting(escapeHtml(body), msgId));

    if (kind === 'quote') {
        html = `<span class="reply-preview-quote">${html}</span>`;
    } else if (marker) {
        html = `<span class="reply-preview-marker">${marker}</span>${html}`;
    }

    if (hasMore) html += ' <span class="reply-preview-more">...</span>';

    return html;
}

function buildQuotedTextPreviewHtml(quotedText, msgId) {
    const escaped = escapeHtml(String(quotedText || ''));
    const formatted = renderCustomEmojis(applyFormatting(escaped, msgId));
    return `<span class="reply-preview-quote">${formatted}</span>`;
}

function showReplyIndicator(replyToId, replyToText, quotedText = null, quoteStart = null, quoteEnd = null) {
    const indicator = document.getElementById('replyIndicator');
    const previewSpan = document.getElementById('replyPreviewText');

    if (indicator && previewSpan) {
        previewSpan.innerHTML = quotedText
            ? buildQuotedTextPreviewHtml(quotedText, replyToId)
            : buildReplyPreviewHtml(replyToText, replyToId);
        previewSpan.dataset.replyToId = String(replyToId);
        if (quotedText && Number.isInteger(quoteStart) && Number.isInteger(quoteEnd)) {
            previewSpan.dataset.quoteStart = String(quoteStart);
            previewSpan.dataset.quoteEnd = String(quoteEnd);
        } else {
            delete previewSpan.dataset.quoteStart;
            delete previewSpan.dataset.quoteEnd;
        }
        indicator.style.display = 'flex';

        pendingReply = {
            id: replyToId,
            text: normalizeEmojiShortcodes(replyToText),
            ...(quotedText ? { quotedText: normalizeEmojiShortcodes(quotedText) } : {}),
            ...(quotedText && Number.isInteger(quoteStart) && Number.isInteger(quoteEnd)
                ? { quoteStart, quoteEnd } : {})
        };

        const input = document.getElementById('messageInput');
        if (input) input.focus();
    }
}

function cancelReply() {
    const indicator = document.getElementById('replyIndicator');
    if (indicator) indicator.style.display = 'none';
    pendingReply = null;
}

document.getElementById('cancelReplyBtn')?.addEventListener('click', cancelReply);

// ---------- Message reactions (uses the shared custom emoji picker) ----------
let pendingReactionEmojiSelection = null;
let openSharedEmojiPicker = null;
let suppressOutsideEmojiCloseUntil = 0;

function applyMessageReaction(msg, messageElement, emojiValue) {
    if (!Array.isArray(msg.reactions)) msg.reactions = [];

    const existing = msg.reactions.find(item => item.emoji === emojiValue);
    if (existing) {
        const currentCount = Math.max(0, Number(existing.count) || 0);
        if (!existing.reacted) {
            existing.reacted = true;
            existing.count = currentCount + 1;
        } else {
            existing.reacted = false;
            existing.count = Math.max(0, currentCount - 1);
        }

        if (existing.count === 0) {
            msg.reactions = msg.reactions.filter(item => item !== existing);
        }
    } else {
        msg.reactions.push({ emoji: emojiValue, count: 1, reacted: true });
    }

    saveMessages();
    renderReactionBar(msg, messageElement);
}

function renderReactionBar(msg, messageElement) {
    messageElement.querySelector('.message-reactions')?.remove();

    const reactions = Array.isArray(msg.reactions) ? msg.reactions : [];
    const canAddReactions = msg.reactionsEnabled === true;
    if (!reactions.length && !canAddReactions) return;
    const bar = document.createElement('div');
    bar.className = 'message-reactions';
    bar.style.marginLeft = '46px';

    reactions.forEach((reaction) => {
        if (!reaction || !reaction.emoji || !reaction.count) return;

        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'reaction-chip' + (reaction.reacted ? ' is-selected' : '');
        chip.setAttribute('aria-label', `${reaction.emoji} reaction, ${reaction.count}`);
        chip.setAttribute('aria-pressed', reaction.reacted ? 'true' : 'false');

        const emoji = document.createElement('span');
        emoji.className = 'reaction-emoji';
        emoji.innerHTML = renderCustomEmojis(escapeHtml(reaction.emoji));

        const count = document.createElement('span');
        count.className = 'reaction-count';
        count.textContent = String(reaction.count);

        chip.append(emoji, count);
        chip.addEventListener('click', (event) => {
            event.stopPropagation();
            const currentCount = Math.max(0, Number(reaction.count) || 0);
            reaction.reacted = !reaction.reacted;
            reaction.count = Math.max(0, currentCount + (reaction.reacted ? 1 : -1));
            if (reaction.count <= 0) {
                msg.reactions = msg.reactions.filter(item => item !== reaction);
            }
            saveMessages();
            renderReactionBar(msg, messageElement);
        });
        bar.appendChild(chip);
    });

    if (canAddReactions) {
        const addButton = document.createElement('button');
        addButton.type = 'button';
        addButton.className = 'reaction-add-btn';
        addButton.innerHTML = '<img src="icons/plus.png" alt="" aria-hidden="true">';
        addButton.setAttribute('aria-label', 'Add a reaction');
        addButton.setAttribute('title', 'Add a reaction');

        addButton.addEventListener('click', (event) => {
            event.stopPropagation();
            if (typeof openSharedEmojiPicker !== 'function') return;

            openSharedEmojiPicker((emojiId) => {
                const meta = customEmojiMeta[emojiId];
                if (!meta) return;
                const shortcode = `:${meta.shortcode}:`;
                applyMessageReaction(msg, messageElement, shortcode);
            });
        });

        bar.appendChild(addButton);
    }

    messageElement.appendChild(bar);
}

function getVisibleMessageIds() {
    if (currentSearchTerm.trim()) {
        const term = currentSearchTerm.trim().toLowerCase();
        return messages
            .filter(m => (m.text || '').toLowerCase().includes(term))
            .map(m => m.id);
    }
    return messages.map(m => m.id);
}

function syncSelectionBar() {
    let bar = document.getElementById('selectionBar');
    const chatContainer = document.querySelector('.chat-container');
    const messagesEl = document.getElementById('messages');
    if (!chatContainer || !messagesEl) return;

    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'selectionBar';
        bar.className = 'selection-bar';
        bar.innerHTML = `
            <span class="selection-bar-count" id="selectionCount">0 selected</span>
            <div class="selection-bar-actions">
                <button type="button" class="selection-action-btn" id="selectAllVisibleBtn">Select all</button>
                <button type="button" class="selection-action-btn" id="copySelectedBtn">Copy</button>
                <button type="button" class="selection-action-btn" id="bookmarkSelectedBtn">Bookmark</button>
                <button type="button" class="selection-action-btn" id="pinSelectedBtn">Pin</button>
                <button type="button" class="selection-action-btn" id="reactSelectedBtn">Add Reaction</button>
                <button type="button" class="selection-action-btn" id="exportSelectedBtn">Export</button>
                <button type="button" class="selection-action-btn delete-btn" id="deleteSelectedBtn">Delete</button>
            </div>
            <div class="selection-bar-cancel-wrap">
                <button type="button" class="selection-action-btn" id="cancelSelectionBtn">Cancel</button>
            </div>
        `;
        chatContainer.insertBefore(bar, messagesEl);

        bar.querySelector('#selectAllVisibleBtn')?.addEventListener('click', () => {
            const visibleIds = getVisibleMessageIds();
            const allSelected = visibleIds.length > 0 && visibleIds.every(id => selectedMessageIds.has(id));
            if (allSelected) {
                visibleIds.forEach(id => selectedMessageIds.delete(id));
            } else {
                visibleIds.forEach(id => selectedMessageIds.add(id));
            }
            displayMessages();
        });

        bar.querySelector('#copySelectedBtn').addEventListener('click', () => {
            const chosen = messages.filter(m => selectedMessageIds.has(m.id));
            if (!chosen.length) return;
            const text = chosen.map(m => `[${m.time}] User: ${m.text}`).join('\n');
            navigator.clipboard?.writeText(text).catch(() => {});
        });

        bar.querySelector('#exportSelectedBtn').addEventListener('click', () => {
            const chosen = messages.filter(m => selectedMessageIds.has(m.id));
            if (!chosen.length) return;
            const lines = chosen.map(m => {
                const date = new Date(m.fullDate);
                const stamp = isNaN(date) ? m.time : date.toLocaleString();
                let line = `[${stamp}] User: ${m.text}`;
                if (m.replyTo) {
                    line = `[${stamp}] User (replying to "${(m.replyTo.text || '').replace(/\s+/g, ' ')}"): ${m.text}`;
                }
                if (m.quote && m.quote.text) {
                    line += ` [quoted: "${String(m.quote.text).replace(/\s+/g, ' ')}"]`;
                }
                if (m.edited) line += ' (edited)';
                return line;
            });
            const blob = new Blob([lines.join('\n\n')], { type: 'text/plain;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'roomgather-selected.txt';
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        });

        bar.querySelector('#bookmarkSelectedBtn').addEventListener('click', () => {
            const chosen = messages.filter(m => selectedMessageIds.has(m.id));
            if (!chosen.length) return;
            const allBookmarked = chosen.every(m => Boolean(m.bookmarked));
            const stamp = getCurrentFullTimestamp();
            chosen.forEach(m => {
                if (allBookmarked) {
                    m.bookmarked = false;
                    delete m.bookmarkedAt;
                    delete m.bookmarkedTime;
                    delete m.lastBookmarkedAt;
                    delete m.lastBookmarkedTime;
                } else {
                    m.bookmarked = true;
                    if (!m.bookmarkedAt) {
                        m.bookmarkedAt = stamp.fullDate;
                        m.bookmarkedTime = stamp.time;
                    }
                    m.lastBookmarkedAt = stamp.fullDate;
                    m.lastBookmarkedTime = stamp.time;
                }
            });
            saveMessages();
            exitSelectionMode();
        });

        bar.querySelector('#pinSelectedBtn').addEventListener('click', () => {
            const chosen = messages.filter(m => selectedMessageIds.has(m.id));
            if (!chosen.length) return;
            const allPinned = chosen.every(m => Boolean(m.pinned));
            chosen.forEach(m => {
                m.pinned = !allPinned;
                delete m.pinnedAt;
                delete m.pinnedTime;
                delete m.lastPinnedAt;
                delete m.lastPinnedTime;
            });
            saveMessages();
            exitSelectionMode();
        });

        bar.querySelector('#reactSelectedBtn').addEventListener('click', (e) => {
            e.stopPropagation();
            const chosen = messages.filter(m => selectedMessageIds.has(m.id));
            if (!chosen.length || typeof openSharedEmojiPicker !== 'function') return;
            openSharedEmojiPicker((emojiId) => {
                const meta = customEmojiMeta[emojiId];
                const shortcode = meta ? `:${meta.shortcode}:` : String(emojiId || '');
                if (!shortcode) return;
                chosen.forEach(m => {
                    m.reactionsEnabled = true;
                    if (!Array.isArray(m.reactions)) m.reactions = [];
                    const existing = m.reactions.find(item => item.emoji === shortcode);
                    if (existing) {
                        if (!existing.reacted) {
                            existing.reacted = true;
                            existing.count = Math.max(1, (Number(existing.count) || 0) + 1);
                        }
                    } else {
                        m.reactions.push({ emoji: shortcode, count: 1, reacted: true });
                    }
                });
                saveMessages();
                exitSelectionMode();
            });
        });

        bar.querySelector('#deleteSelectedBtn').addEventListener('click', () => {
            if (!selectedMessageIds.size) return;
            pendingBatchDelete = true;
            pendingDeleteId = null;
            const modalBody = deleteModal?.querySelector('.modal-body p');
            if (modalBody) {
                modalBody.textContent = `Delete ${selectedMessageIds.size} selected message(s)?`;
            }
            if (deleteModal) deleteModal.style.display = 'flex';
        });

        document.getElementById('cancelSelectionBtn').addEventListener('click', () => {
            exitSelectionMode();
        });
    }

    const count = selectedMessageIds.size;
    bar.classList.toggle('visible', selectionMode);
    const countEl = bar.querySelector('#selectionCount');
    if (countEl) countEl.textContent = `${count} selected`;

    const chosen = messages.filter(m => selectedMessageIds.has(m.id));
    const copyBtn = bar.querySelector('#copySelectedBtn');
    const bookmarkBtn = bar.querySelector('#bookmarkSelectedBtn');
    const pinBtn = bar.querySelector('#pinSelectedBtn');
    const reactBtn = bar.querySelector('#reactSelectedBtn');
    const exportBtn = bar.querySelector('#exportSelectedBtn');
    const deleteBtn = bar.querySelector('#deleteSelectedBtn');
    if (copyBtn) copyBtn.disabled = count === 0;
    if (bookmarkBtn) {
        bookmarkBtn.disabled = count === 0;
        bookmarkBtn.textContent = chosen.length > 0 && chosen.every(m => Boolean(m.bookmarked)) ? 'Unbookmark' : 'Bookmark';
    }
    if (pinBtn) {
        pinBtn.disabled = count === 0;
        pinBtn.textContent = chosen.length > 0 && chosen.every(m => Boolean(m.pinned)) ? 'Unpin' : 'Pin';
    }
    if (reactBtn) reactBtn.disabled = count === 0;
    if (exportBtn) exportBtn.disabled = count === 0;
    if (deleteBtn) deleteBtn.disabled = count === 0;
    const selectAllBtn = bar.querySelector('#selectAllVisibleBtn');
    if (selectAllBtn) {
        const visibleIds = getVisibleMessageIds();
        const allSelected = visibleIds.length > 0 && visibleIds.every(id => selectedMessageIds.has(id));
        selectAllBtn.disabled = visibleIds.length === 0;
        selectAllBtn.textContent = allSelected ? 'Deselect all' : 'Select all';
    }
}

function enterSelectionMode(initialMessageId = null) {
    selectionMode = true;
    if (initialMessageId !== null && initialMessageId !== undefined) {
        selectedMessageIds.add(initialMessageId);
    }
    closeMessageMenu();
    displayMessages();
}

function exitSelectionMode() {
    selectionMode = false;
    selectedMessageIds.clear();
    pendingBatchDelete = false;
    syncSelectionBar();
    displayMessages();
}

function toggleMessageSelection(messageId) {
    if (selectedMessageIds.has(messageId)) {
        selectedMessageIds.delete(messageId);
    } else {
        selectedMessageIds.add(messageId);
    }
    displayMessages();
}

function isNearBottom(container, threshold = 80) {
    if (!container) return true;
    return container.scrollHeight - container.scrollTop - container.clientHeight <= threshold;
}

function updateJumpToPresentButton() {
    const container = document.getElementById('messages');
    const btn = document.getElementById('jumpToPresentBtn');
    const badge = document.getElementById('jumpToPresentBadge');
    if (!container || !btn) return;

    const hasOverflow = container.scrollHeight > container.clientHeight + 4;
    const scrolledUp = hasOverflow && !isNearBottom(container);
    isUserScrolledUp = scrolledUp;

    if (!scrolledUp) {
        unreadCount = 0;
    }

    btn.classList.toggle('visible', scrolledUp);
    btn.setAttribute('aria-hidden', scrolledUp ? 'false' : 'true');

    if (badge) {
        if (unreadCount > 0 && scrolledUp) {
            badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
            badge.classList.add('visible');
        } else {
            badge.textContent = '';
            badge.classList.remove('visible');
        }
    }
}

function ensureJumpToPresentButton() {
    const chatContainer = document.querySelector('.chat-container');
    const bottomBar = document.querySelector('.bottom-bar');
    if (!chatContainer || !bottomBar) return null;

    let btn = document.getElementById('jumpToPresentBtn');
    if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'jumpToPresentBtn';
        btn.className = 'jump-to-present-btn';
        btn.setAttribute('aria-label', 'Jump to present');
        btn.setAttribute('title', 'Jump to present');
        btn.setAttribute('aria-hidden', 'true');
        btn.innerHTML = `
            <img class="jump-arrow" src="icons/down.png" width="18" height="18" alt="" aria-hidden="true">
            <span class="jump-badge" id="jumpToPresentBadge"></span>
        `;
        btn.addEventListener('click', () => {
            const container = document.getElementById('messages');
            if (!container) return;
            unreadCount = 0;
            isUserScrolledUp = false;
            container.scrollTo({
                top: container.scrollHeight,
                behavior: 'smooth'
            });
            setTimeout(updateJumpToPresentButton, 250);
        });
        chatContainer.insertBefore(btn, bottomBar);
    }
    return btn;
}

function setupJumpToPresent() {
    const container = document.getElementById('messages');
    ensureJumpToPresentButton();
    if (!container) return;

    if (!container.dataset.jumpWired) {
        container.dataset.jumpWired = 'true';
        container.addEventListener('scroll', () => {
            updateJumpToPresentButton();
        }, { passive: true });
    }
    updateJumpToPresentButton();
}

function displayMessages() {
    const container = document.getElementById('messages');
    if (!container) return;

    container.innerHTML = '';

    let filtered = messages;

    if (currentSearchTerm.trim()) {
        const term = currentSearchTerm.trim().toLowerCase();

        filtered = messages.filter(m =>
            (m.text || '').toLowerCase().includes(term)
        );
    }

    filtered.forEach(msg => {
        const isSelected = selectedMessageIds.has(msg.id);
        const div = document.createElement('div');
        div.className = 'message' + (selectionMode ? ' selection-mode-active' : '') + (isSelected ? ' is-selected' : '');
        div.setAttribute('data-id', msg.id);

        const editedMark = msg.edited
            ? `<span class="edited-mark" data-id="${msg.id}" role="button" tabindex="0" title="View edit history">(edited)</span>`
            : '';

        const pinnedMark = msg.pinned
            ? '<img src="icons/pin.png" width="12" height="12" alt="Pinned" class="message-mark">'
            : '';

        const bookmarkMark = msg.bookmarked
            ? '<img src="icons/bookmark.png" width="12" height="12" alt="Bookmarked" class="message-mark">'
            : '';

        const marksHtml = (msg.edited || msg.pinned || msg.bookmarked)
            ? `<span class="message-marks">${editedMark}${pinnedMark}${bookmarkMark}</span>`
            : '';

        const renderedText = renderMessageHtml(msg.text, msg.id);

        const sourceMsg = msg.quote ? messages.find(m => m.id === msg.quote.id) : null;
        const nestedQuoteHtml = sourceMsg && sourceMsg.quote
            ? `<div class="message-quote-preview message-quote-nested">
                   <span class="quote-preview-label">Quoted:</span>
                   <span class="quote-preview-content">${renderQuoteRichHtml(sourceMsg.quote.text || '', sourceMsg.quote.id)}</span>
               </div>`
            : '';

        const quoteBlockHtml = msg.quote
            ? `<div class="message-quote-preview" data-quote-id="${escapeHtml(String(msg.quote.id))}"
                   ${Number.isInteger(msg.quote.quoteStart) && Number.isInteger(msg.quote.quoteEnd)
                       ? `data-quote-start="${msg.quote.quoteStart}" data-quote-end="${msg.quote.quoteEnd}"` : ''}
                   aria-label="Quoted message">
                   ${nestedQuoteHtml}
                   <span class="quote-preview-label">Quoted:</span>
                   <span class="quote-preview-content">${renderQuoteRichHtml(msg.quote.text || '', msg.quote.id)}</span>
               </div>`
            : '';

        let innerHtml = quoteBlockHtml;

        if (msg.replyTo) {
            const originalMsg = messages.find(
                m => m.id === msg.replyTo.id
            );

            const renderedReply = msg.quotedText
                ? buildQuotedTextPreviewHtml(msg.quotedText, msg.replyTo.id)
                : (originalMsg
                    ? buildReplyPreviewHtml(originalMsg.text, originalMsg.id)
                    : '[deleted message]');

            innerHtml += `
                <div class="message-reply-preview" data-reply-to-id="${escapeHtml(String(msg.replyTo.id))}"
                    ${msg.quotedText && Number.isInteger(msg.quoteStart) && Number.isInteger(msg.quoteEnd)
                        ? `data-quote-start="${msg.quoteStart}" data-quote-end="${msg.quoteEnd}"` : ''}
                    role="button" tabindex="0" aria-label="Jump to quoted passage in original message">
                    <span class="reply-preview-label">Replying to:</span>
                    <span class="reply-preview-content">${renderedReply}</span>
                </div>

                <div class="message-main-row">
                    ${selectionMode ? `<span class="selection-check" aria-hidden="true">${isSelected ? '✓' : ''}</span>` : ''}<span class="username-label">User:</span>
                    <span class="msg-text-body">${renderedText}</span>
                    <span class="timestamp">${formatMessageDate(msg.fullDate, msg.time)}</span>
                </div>
            `;
        } else {
            innerHtml += `
                <div class="message-main-row">
                    ${selectionMode ? `<span class="selection-check" aria-hidden="true">${isSelected ? '✓' : ''}</span>` : ''}<span class="username-label">User:</span>
                    <span class="msg-text-body">${renderedText}</span>
                    <span class="timestamp">${formatMessageDate(msg.fullDate, msg.time)}</span>
                </div>
            `;
        }

        div.innerHTML = innerHtml;

        if (marksHtml) {
            const body = div.querySelector('.msg-text-body');
            let host = body;
            const last = body.lastElementChild;
            if (last && (last.tagName === 'UL' || last.tagName === 'OL') && last.lastElementChild) {
                host = last.lastElementChild;
            }
            host.insertAdjacentHTML('beforeend', marksHtml);
        }

        renderReactionBar(msg, div);
        if (selectionMode) {
            div.addEventListener('click', (e) => {
                if (e.target.closest('a, .spoiler, .edited-mark')) return;
                e.stopPropagation();
                toggleMessageSelection(msg.id);
            });
        }
        container.appendChild(div);
    });
    syncSelectionBar();

    const prevCount = lastSeenMessageCount;
    const addedCount = Math.max(0, messages.length - prevCount);
    lastSeenMessageCount = messages.length;

    const wasScrolledUp = isUserScrolledUp && container.scrollHeight > container.clientHeight;
    if (addedCount > 0 && wasScrolledUp && !currentSearchTerm.trim()) {
        unreadCount += addedCount;
    }

    if (!wasScrolledUp || currentSearchTerm.trim()) {
        unreadCount = 0;
        if (container.scrollHeight > container.clientHeight) {
            container.scrollTop = container.scrollHeight;
        } else {
            container.scrollTop = 0;
        }
    }

    attachLongPress();
    attachScrollCancel();
    applyFontSize();
    renderPinnedBar();
    setupJumpToPresent();
}

function updateCharCounter() {
    const input = document.getElementById('messageInput');
    const counter = document.getElementById('charCounter');
    if (input && counter) {
        const len = input.value.length;
        counter.textContent = len;
        counter.classList.toggle('visible', len > 0);
    }
}

// ---------- search ----------
function setupSearch() {
    const searchInput = document.getElementById('searchInput');
    const clearSearchBtn = document.getElementById('clearSearchBtn');
    const searchIconBtn = document.getElementById('searchIconBtn');
    const mainHeader = document.getElementById('mainHeader');
    const searchHeader = document.getElementById('searchHeader');

    if (searchIconBtn) {
        searchIconBtn.addEventListener('click', () => {
            mainHeader.style.display = 'none';
            searchHeader.style.display = 'flex';
            setTimeout(() => {
                if (searchInput) {
                    searchInput.focus();
                }
            }, 50);
        });
    }
    if (searchInput) {
        searchInput.addEventListener('input', (e) => {
            currentSearchTerm = e.target.value;
            displayMessages();
        });
    }
    if (clearSearchBtn) {
        clearSearchBtn.addEventListener('click', () => {
            if (searchInput) { searchInput.value = ''; currentSearchTerm = ''; displayMessages(); }
            searchHeader.style.display = 'none';
            mainHeader.style.display = 'flex';
        });
    }
}

// ---------- Custom emoji picker ----------
const customEmojis = [
    { id: 'rg_slight_smile', shortcode: 'slight_smile', name: 'Slightly Smiling Face', category: '😊' },
    { id: 'rg_relaxed', shortcode: 'relaxed', name: 'Smiling Face', category: '😊' },
    { id: 'rg_neutral', shortcode: 'neutral', name: 'Neutral Face', category: '😊' },
    { id: 'rg_frowning', shortcode: 'frowning', name: 'Frowning Face', category: '😊' },
    { id: 'rg_skull', shortcode: 'skull', name: 'Skull', category: '😊' },
    { id: 'rg_crossbones', shortcode: 'crossbones', name: 'Skull and Crossbones', category: '😊' },
    { id: 'rg_victory', shortcode: 'v', name: 'Victory Hand', category: '🚶' },
    { id: 'rg_index_up', shortcode: 'index_up', name: 'Index Pointing Up', category: '🚶' },
    { id: 'rg_writing', shortcode: 'writing', name: 'Writing Hand', category: '🚶' },
    { id: 'rg_turkey', shortcode: 'turkey', name: 'Turkey', category: '🐶' },
    { id: 'rg_shamrock', shortcode: 'shamrock', name: 'Shamrock', category: '🐶' },
    { id: 'rg_sun', shortcode: 'sun', name: 'Sun', category: '🐶' },
    { id: 'rg_cloud', shortcode: 'cloud', name: 'Cloud', category: '🐶' },
    { id: 'rg_umbrella', shortcode: 'umbrella', name: 'Umbrella', category: '🐶' },
    { id: 'rg_umbrella_rain', shortcode: 'umbrella_rain', name: 'Umbrella with Rain Drops', category: '🐶' },
    { id: 'rg_zap', shortcode: 'zap', name: 'High Voltage', category: '🐶' },
    { id: 'rg_snowflake', shortcode: 'snowflake', name: 'Snowflake', category: '🐶' },
    { id: 'rg_snowman_winter', shortcode: 'snowman_winter', name: 'Snowman', category: '🐶' },
    { id: 'rg_snowman', shortcode: 'snowman', name: 'Snowman Without Snow', category: '🐶' },
    { id: 'rg_comet', shortcode: 'comet', name: 'Comet', category: '🐶' },
    { id: 'rg_coffee', shortcode: 'coffee', name: 'Hot Beverage', category: '🍔' },
    { id: 'rg_pumpkin', shortcode: 'pumpkin', name: 'Jack-O-Lantern', category: '⚽' },
    { id: 'rg_xmas_tree', shortcode: 'xmas_tree', name: 'Christmas Tree', category: '⚽'},
    { id: 'rg_spades', shortcode: 'spades', name: 'Spade Suit', category: '⚽' },
    { id: 'rg_hearts', shortcode: 'hearts', name: 'Heart Suit', category: '⚽' },
    { id: 'rg_diamonds', shortcode: 'diamonds', name: 'Diamond Suit', category: '⚽' },
    { id: 'rg_clubs', shortcode: 'clubs', name: 'Club Suit', category: '⚽' },
    { id: 'rg_chess_pawn', shortcode: 'chess', name: 'Chess Pawn', category: '⚽' },
    { id: 'rg_hotsprings', shortcode: 'hotsprings', name: 'Hot Springs', category: '🚗' },
    { id: 'rg_anchor', shortcode: 'anchor', name: 'Anchor', category: '🚗' },
    { id: 'rg_airplane', shortcode: 'airplane', name: 'Airplane', category: '🚗' },
    { id: 'rg_telephone', shortcode: 'telephone', name: 'Telephone', category: '💡' },
    { id: 'rg_keyboard', shortcode: 'keyboard', name: 'Keyboard', category: '💡' },
    { id: 'rg_mail', shortcode: 'mail', name: 'Envelope', category: '💡' },
    { id: 'rg_pencil', shortcode: 'pencil', name: 'Pencil', category: '💡' },
    { id: 'rg_nib', shortcode: 'nib', name: 'Black Nib', category: '💡' },
    { id: 'rg_scissors', shortcode: 'scissors', name: 'Scissors', category: '💡' },
    { id: 'rg_hourglass', shortcode: 'hourglass', name: 'Hourglass Done', category: '💡' },
    { id: 'rg_waiting', shortcode: 'waiting', name: 'Hourglass Not Done', category: '💡' },
    { id: 'rg_watch', shortcode: 'watch', name: 'Watch', category: '💡' },
    { id: 'rg_hammer_pick', shortcode: 'hammer_pick', name: 'Hammer and Pick', category: '💡' },
    { id: 'rg_swords', shortcode: 'swords', name: 'Crossed Swords', category: '💡' },
    { id: 'rg_gear', shortcode: 'gear', name: 'Gear', category: '💡' },
    { id: 'rg_balance', shortcode: 'balance', name: 'Balance Scale', category: '💡' },
    { id: 'rg_alembic', shortcode: 'alembic', name: 'Alembic', category: '💡' },
    { id: 'rg_coffin', shortcode: 'coffin', name: 'Coffin', category: '💡' },
    { id: 'rg_urn', shortcode: 'urn', name: 'Funeral Urn', category: '💡' },
    { id: 'rg_heart_exclamation', shortcode: 'heart_exclamation', name: 'Heart Exclamation', category: '❤️' },
    { id: 'rg_heart', shortcode: 'heart', name: 'Red Heart', category: '❤️' },
    { id: 'rg_black_circle', shortcode: 'black_circle', name: 'Black Circle', category: '❤️' },
    { id: 'rg_white_circle', shortcode: 'white_circle', name: 'White Circle', category: '❤️' },
    { id: 'rg_black_square', shortcode: 'black_square', name: 'Black Large Square', category: '❤️' },
    { id: 'rg_white_square', shortcode: 'white_square', name: 'White Large Square', category: '❤️' },
    { id: 'rg_black_medium', shortcode: 'black_medium', name: 'Black Medium Square', category: '❤️' },
    { id: 'rg_white_medium', shortcode: 'white_medium', name: 'White Medium Square', category: '❤️' },
    { id: 'rg_black_small', shortcode: 'black_small', name: 'Black Medium-Small Square', category: '❤️' },
    { id: 'rg_white_small', shortcode: 'white_small', name: 'White Medium-Small Square', category: '❤️' },
    { id: 'rg_black_tiny', shortcode: 'black_tiny', name: 'Black Small Square', category: '❤️' },
    { id: 'rg_white_tiny', shortcode: 'white_tiny', name: 'White Small Square', category: '❤️' },
    { id: 'rg_wheelchair_sign', shortcode: 'wheelchair_sign', name: 'Wheelchair Symbol', category: '❤️' },
    { id: 'rg_warning', shortcode: 'warning', name: 'Warning', category: '❤️' },
    { id: 'rg_radioactive', shortcode: 'radioactive', name: 'Radioactive', category: '❤️' },
    { id: 'rg_biohazard', shortcode: 'biohazard', name: 'Biohazard', category: '❤️' },
    { id: 'rg_up', shortcode: 'up', name: 'Up Arrow', category: '❤️' },
    { id: 'rg_upright', shortcode: 'upright', name: 'Up-Right Arrow', category: '❤️' },
    { id: 'rg_right', shortcode: 'right', name: 'Right Arrow', category: '❤️' },
    { id: 'rg_downright', shortcode: 'downright', name: 'Down-Right Arrow', category: '❤️' },
    { id: 'rg_down', shortcode: 'down', name: 'Down Arrow', category: '❤️' },
    { id: 'rg_downleft', shortcode: 'downleft', name: 'Down-Left Arrow', category: '❤️' },
    { id: 'rg_left', shortcode: 'left', name: 'Left Arrow', category: '❤️' },
    { id: 'rg_upleft', shortcode: 'upleft', name: 'Up-Left Arrow', category: '❤️' },
    { id: 'rg_updown', shortcode: 'updown', name: 'Up-Down Arrow', category: '❤️' },
    { id: 'rg_leftright', shortcode: 'leftright', name: 'Left-Right Arrow', category: '❤️' },
    { id: 'rg_undo', shortcode: 'undo', name: 'Right Arrow Curving Left', category: '❤️' },
    { id: 'rg_redo', shortcode: 'redo', name: 'Left Arrow Curving Right', category: '❤️' },
    { id: 'rg_upturn', shortcode: 'upturn', name: 'Right Arrow Curving Up', category: '❤️' },
    { id: 'rg_downturn', shortcode: 'downturn', name: 'Right Arrow Curving Down', category: '❤️' },
    { id: 'rg_play', shortcode: 'play', name: 'Play Button', category: '❤️' },
    { id: 'rg_rewind', shortcode: 'rewind', name: 'Reverse Button', category: '❤️' },
    { id: 'rg_eject', shortcode: 'eject', name: 'Eject Button', category: '❤️' },
    { id: 'rg_star_david', shortcode: 'star_david', name: 'Star of David', category: '❤️' },
    { id: 'rg_dharma', shortcode: 'dharma', name: 'Wheel of Dharma', category: '❤️' },
    { id: 'rg_yinyang', shortcode: 'yinyang', name: 'Yin Yang', category: '❤️' },
    { id: 'rg_cross', shortcode: 'cross', name: 'Latin Cross', category: '❤️' },
    { id: 'rg_orthodox', shortcode: 'orthodox', name: 'Orthodox Cross', category: '❤️' },
    { id: 'rg_islam', shortcode: 'islam', name: 'Star and Crescent', category: '❤️' },
    { id: 'rg_peace', shortcode: 'peace', name: 'Peace Symbol', category: '❤️' },
    { id: 'rg_atom', shortcode: 'atom', name: 'Atom Symbol', category: '❤️' },
    { id: 'rg_aries', shortcode: 'aries', name: 'Aries', category: '❤️' },
    { id: 'rg_taurus', shortcode: 'taurus', name: 'Taurus', category: '❤️' },
    { id: 'rg_gemini', shortcode: 'gemini', name: 'Gemini', category: '❤️' },
    { id: 'rg_cancer', shortcode: 'cancer', name: 'Cancer', category: '❤️' },
    { id: 'rg_leo', shortcode: 'leo', name: 'Leo', category: '❤️' },
    { id: 'rg_virgo', shortcode: 'virgo', name: 'Virgo', category: '❤️' },
    { id: 'rg_libra', shortcode: 'libra', name: 'Libra', category: '❤️' },
    { id: 'rg_scorpio', shortcode: 'scorpio', name: 'Scorpio', category: '❤️' },
    { id: 'rg_sagittarius', shortcode: 'sagittarius', name: 'Sagittarius', category: '❤️' },
    { id: 'rg_capricorn', shortcode: 'capricorn', name: 'Capricorn', category: '❤️' },
    { id: 'rg_aquarius', shortcode: 'aquarius', name: 'Aquarius', category: '❤️' },
    { id: 'rg_pisces', shortcode: 'pisces', name: 'Pisces', category: '❤️' },
    { id: 'rg_ophiuchus', shortcode: 'ophiuchus', name: 'Ophiuchus', category: '❤️' },
    { id: 'rg_female', shortcode: 'female', name: 'Female Sign', category: '❤️' },
    { id: 'rg_male', shortcode: 'male', name: 'Male Sign', category: '❤️' },
    { id: 'rg_transgender', shortcode: 'transgender', name: 'Transgender Symbol', category: '❤️' },
    { id: 'rg_multiply', shortcode: 'multiply', name: 'Multiply', category: '❤️' },
    { id: 'rg_infinity', shortcode: 'infinity', name: 'Infinity', category: '❤️' },
    { id: 'rg_urgent', shortcode: 'urgent', name: 'Double Exclamation Mark', category: '❤️' },
    { id: 'rg_doubt', shortcode: 'doubt', name: 'Exclamation Question Mark', category: '❤️' },
    { id: 'rg_sinewave', shortcode: 'sinewave', name: 'Wavy Dash', category: '❤️' },
    { id: 'rg_hashtag', shortcode: 'hashtag', name: 'Keycap Number Sign', category: '❤️' },
    { id: 'rg_asterisk', shortcode: 'asterisk', name: 'Keycap Asterisk', category: '❤️' },
    { id: 'rg_zero', shortcode: 'zero', name: 'Keycap Digit Zero', category: '❤️' },
    { id: 'rg_one', shortcode: 'one', name: 'Keycap Digit One', category: '❤️' },
    { id: 'rg_two', shortcode: 'two', name: 'Keycap Digit Two', category: '❤️' },
    { id: 'rg_three', shortcode: 'three', name: 'Keycap Digit Three', category: '❤️' },
    { id: 'rg_four', shortcode: 'four', name: 'Keycap Digit Four', category: '❤️' },
    { id: 'rg_five', shortcode: 'five', name: 'Keycap Digit Five', category: '❤️' },
    { id: 'rg_six', shortcode: 'six', name: 'Keycap Digit Six', category: '❤️' },
    { id: 'rg_seven', shortcode: 'seven', name: 'Keycap Digit Seven', category: '❤️' },
    { id: 'rg_eight', shortcode: 'eight', name: 'Keycap Digit Eight', category: '❤️' },
    { id: 'rg_nine', shortcode: 'nine', name: 'Keycap Digit Nine', category: '❤️' },
    { id: 'rg_info', shortcode: 'info', name: 'Information', category: '❤️' },
    { id: 'rg_m_button', shortcode: 'm_button', name: 'Circled M', category: '❤️' },
    { id: 'rg_congratulations', shortcode: 'congratulations', name: 'Japanese “Congratulations” Button', category: '❤️' },
    { id: 'rg_secret', shortcode: 'secret', name: 'Japanese “Secret” Button', category: '❤️' },
    { id: 'rg_medical', shortcode: 'medical', name: 'Medical Symbol', category: '❤️' },
    { id: 'rg_recycle', shortcode: 'recycle', name: 'Recycling Symbol', category: '❤️' },
    { id: 'rg_fleurdelis', shortcode: 'fleurdelis', name: 'Fleur-de-lis', category: '❤️' },
    { id: 'rg_check', shortcode: 'check', name: 'Check Mark Button', category: '❤️' },
    { id: 'rg_checkbox', shortcode: 'checkbox', name: 'Check Box with Check', category: '❤️' },
    { id: 'rg_checkmark', shortcode: 'checkmark', name: 'Check Mark', category: '❤️' },
    { id: 'rg_x', shortcode: 'x', name: 'Cross Mark', category: '❤️' },
    { id: 'rg_zigzag', shortcode: 'zigzag', name: 'Part Alternation Mark', category: '❤️' },
    { id: 'rg_required', shortcode: 'required', name: 'Eight-Spoked Asterisk', category: '❤️' },
    { id: 'rg_focus', shortcode: 'focus', name: 'Eight-Pointed Star', category: '❤️' },
    { id: 'rg_active', shortcode: 'active', name: 'Sparkle', category: '❤️' },
    { id: 'rg_copyright', shortcode: 'copyright', name: 'Copyright', category: '❤️' },
    { id: 'rg_registered', shortcode: 'registered', name: 'Registered', category: '❤️' },
    { id: 'rg_trademark', shortcode: 'trademark', name: 'Trade Mark', category: '❤️' },
];

const emojiData = { '🕒': [] };
customEmojis.forEach(emoji => {
    if (!emojiData[emoji.category]) emojiData[emoji.category] = [];
    emojiData[emoji.category].push(emoji.id);
});

const categoryTitles = {
    '🕒': 'Recent',
    '😊': 'Smileys',
    '🚶': 'People',
    '🐶': 'Animals & Nature',
    '🍔': 'Food & Drink',
    '⚽': 'Activity',
    '🚗': 'Travel & Places',
    '💡': 'Objects',
    '❤️': 'Symbols',
};

const categoryIcons = ['🕒', '😊', '🚶', '🐶', '🍔', '⚽', '🚗', '💡', '❤️'];

const customEmojiMeta = {};
customEmojis.forEach(e => { customEmojiMeta[e.id] = { shortcode: e.shortcode, name: e.name }; });

const shortcodeToId = {};
customEmojis.forEach(e => { shortcodeToId[e.shortcode] = e.id; });

renderCustomEmojis = function(text) {
    const shortcodes = customEmojis.map(e => e.shortcode).join('|');
    const shortcodeRegex = new RegExp(`:(${shortcodes}):`, 'g');
    let result = text.replace(shortcodeRegex, (match, shortcode) => {
        const id = shortcodeToId[shortcode];
        if (id) {
            return `<img src="emojis/${id}.png" class="inline-emoji" alt="${customEmojiMeta[id].name}" title="${customEmojiMeta[id].name}">`;
        }
        return match;
    });
    const unicodeMap = {
        '🙂': 'slight_smile',
        '☺️': 'relaxed',
        '😐': 'neutral',
        '☹️': 'frowning',
        '💀': 'skull',
        '☠️': 'crossbones',
        '✌️': 'v',
        '☝️': 'index_up',
        '✍️': 'writing',
        '🦃': 'turkey',
        '☀️': 'sun',
        '☁️': 'cloud',
        '☂️': 'umbrella',
        '☔️': 'umbrella_rain',
        '⚡️': 'zap',
        '❄️': 'snowflake',
        '☃️': 'snowman_winter',
        '⛄️': 'snowman',
        '☄️': 'comet',
        '☕️': 'coffee',
        '🎃': 'pumpkin',
        '♠️': 'spades',
        '♥️': 'hearts',
        '♦️': 'diamonds',
        '♣️': 'clubs',
        '♟️': 'chess',
        '♨️': 'hotsprings',
        '✈️': 'airplane',
        '☎️': 'telephone',
        '⌨️': 'keyboard',
        '✉️': 'mail',
        '✏️': 'pencil',
        '✒️': 'nib',
        '✂️': 'scissors',
        '⌛️': 'hourglass',
        '⏳️': 'waiting',
        '⌚️': 'watch',
        '❣️': 'heart_exclamation',
        '❤️': 'heart',
        '⬛': 'black_square',
        '⬜': 'white_square',
        '◼️': 'black_medium',
        '◻️': 'white_medium',
        '◾️': 'black_small',
        '◽️': 'white_small',
        '▪️': 'black_tiny',
        '▫️': 'white_tiny',
        '⚠️': 'warning',
        '☢️': 'radioactive',
        '☣️': 'biohazard',
        '⬆️': 'up',
        '↗️': 'upright',
        '➡️': 'right',
        '↘️': 'downright',
        '⬇️': 'down',
        '↙️': 'downleft',
        '⬅️': 'left',
        '↖️': 'upleft',
        '↕️': 'updown',
        '↔️': 'leftright',
        '↩️': 'undo',
        '↪️': 'redo',
        '⤴️': 'upturn',
        '⤵️': 'downturn',
        '▶️': 'play',
        '◀️': 'rewind',
        '⏏️': 'eject',
        '✡️': 'star_david',
        '☸️': 'dharma',
        '☯️': 'yinyang',
        '✝️': 'cross',
        '☦️': 'orthodox',
        '☪️': 'islam',
        '☮️': 'peace',
        '♈️': 'aries',
        '♉️': 'taurus',
        '♊️': 'gemini',
        '♋️': 'cancer',
        '♌️': 'leo',
        '♍️': 'virgo',
        '♎️': 'libra',
        '♏️': 'scorpio',
        '♐️': 'sagittarius',
        '♑️': 'capricorn',
        '♒️': 'aquarius',
        '♓️': 'pisces',
        '⛎': 'ophiuchus',
        '♀️': 'female',
        '♂️': 'male',
        '✖️': 'multiply',
        '‼️': 'urgent',
        '⁉️': 'doubt',
        '〰️': 'sinewave',
        '#️⃣': 'hashtag',
        '*️⃣': 'asterisk',
        '0️⃣': 'zero',
        '1️⃣': 'one',
        '2️⃣': 'two',
        '3️⃣': 'three',
        '4️⃣': 'four',
        '5️⃣': 'five',
        '6️⃣': 'six',
        '7️⃣': 'seven',
        '8️⃣': 'eight',
        '9️⃣': 'nine',
        'ℹ️': 'info',
        'Ⓜ️': 'm_button',
        '㊗️': 'congratulations',
        '㊙️': 'secret',
        '♻️': 'recycle',
        '✅': 'check',
        '☑️': 'checkbox',
        '✔️': 'checkmark',
        '❌': 'x',
        '〽️': 'zigzag',
        '✳️': 'required',
        '✴️': 'focus',
        '❇️': 'active',
        '©️': 'copyright',
        '®️': 'registered',
        '™️': 'trademark',
        '🎄': 'xmas_tree',
        '☘️': 'shamrock',
        '⚓': 'anchor',
        '⚒️': 'hammer_pick',
        '⚔️': 'swords',
        '⚙️': 'gear',
        '⚖️': 'balance',
        '⚗️': 'alembic',
        '⚰️': 'coffin',
        '⚱️': 'urn',
        '♿': 'wheelchair_sign',
        '⚛️': 'atom',
        '⚧️': 'transgender',
        '♾️': 'infinity',
        '⚕️': 'medical',
        '⚜️': 'fleurdelis',
        '⚫': 'black_circle',
        '⚪': 'white_circle',
    };
    for (const [unicode, shortcode] of Object.entries(unicodeMap)) {
        const id = shortcodeToId[shortcode];
        if (id) {
            const imgTag = `<img src="emojis/${id}.png" class="inline-emoji" alt="${customEmojiMeta[id].name}" title="${customEmojiMeta[id].name}">`;
            const escaped = unicode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            result = result.replace(new RegExp(escaped, 'g'), imgTag);
        }
    }
    return result;
};

let activeCategory = categoryIcons[0];
let recentEmojis = safeParse('roomgather_recent_emojis', []);
recentEmojis = recentEmojis.filter(id => customEmojiMeta[id]);

function saveRecentEmoji(emojiId) {
    recentEmojis = [emojiId, ...recentEmojis.filter(item => item !== emojiId)];
    if (recentEmojis.length > 21) recentEmojis.pop();
    localStorage.setItem('roomgather_recent_emojis', JSON.stringify(recentEmojis));
    emojiData['🕒'] = recentEmojis;
    if (activeCategory === '🕒' && typeof currentRenderGrid === 'function') {
        currentRenderGrid(emojiData['🕒']);
    }
}

let currentRenderGrid = null;
let longPressEnabled = true;
let longPressListenersAttached = false;

function setLongPressEnabled(enabled) {
    longPressEnabled = enabled;
    if (enabled && !longPressListenersAttached) {
        attachLongPress();
    } else if (!enabled && longPressListenersAttached) {
        detachLongPress();
    }
}

// ---------- simplified long press (movement does NOT cancel) ----------
let pressTimer = null;
let startX = 0, startY = 0;
const LONG_PRESS_MS = 600;
const MOVE_THRESHOLD = 25;

function cancelLongPress() {
    if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
    }
}

function onPointerDown(e) {
    if (selectionMode) return;
    if (!longPressEnabled) return;
    if (isInteractionBlocked()) return;

    const target = e.currentTarget;
    if (!target) return;

    if (e.button === 2) {
        e.preventDefault();
        const messageId = parseInt(target.getAttribute('data-id'));
        const currentText = messages.find(m => m.id === messageId)?.text || '';
        showMessageMenu(e.clientX, e.clientY, messageId, currentText);
        return;
    }

    if (e.button !== undefined && e.button !== 0 && e.button !== -1) return;
    if (e.pointerType === 'touch' && e.isPrimary === false) return;

    startX = e.clientX;
    startY = e.clientY;

    const isChristmas = document.body.getAttribute('data-theme') === 'christmas';
    target.style.transition = 'background 0.1s';
    target.style.background = isChristmas ? '#b7dcf6' : '#2a2a2a';
    setTimeout(() => { target.style.background = ''; }, 150);

    cancelLongPress();
    pressTimer = setTimeout(() => {
        if (navigator.vibrate) navigator.vibrate(50);
        const messageId = parseInt(target.getAttribute('data-id'));
        const currentText = messages.find(m => m.id === messageId)?.text || '';
        showMessageMenu(e.clientX, e.clientY, messageId, currentText);
        pressTimer = null;
    }, LONG_PRESS_MS);
}

function onPointerMove(e) {
    if (!pressTimer) return;
    if (Math.abs(e.clientX - startX) > MOVE_THRESHOLD ||
        Math.abs(e.clientY - startY) > MOVE_THRESHOLD) {
        cancelLongPress();
    }
}

function onPointerUp() {
    cancelLongPress();
}

function onPointerCancel() {
    cancelLongPress();
}

function attachLongPress() {
    if (!longPressEnabled) return;
    document.querySelectorAll('.message').forEach(div => {
        div.removeEventListener('pointerdown', onPointerDown);
        div.removeEventListener('pointermove', onPointerMove);
        div.removeEventListener('pointerup', onPointerUp);
        div.removeEventListener('pointercancel', onPointerCancel);

        div.addEventListener('pointerdown', onPointerDown);
        div.addEventListener('pointermove', onPointerMove);
        div.addEventListener('pointerup', onPointerUp);
        div.addEventListener('pointercancel', onPointerCancel);
    });
    longPressListenersAttached = true;
}

function detachLongPress() {
    document.querySelectorAll('.message').forEach(div => {
        div.removeEventListener('pointerdown', onPointerDown);
        div.removeEventListener('pointermove', onPointerMove);
        div.removeEventListener('pointerup', onPointerUp);
        div.removeEventListener('pointercancel', onPointerCancel);
    });
    longPressListenersAttached = false;
}

function setupEmojiPicker() {
    const emojiBtn = document.getElementById('emojiBtn');
    const picker = document.getElementById('emojiPicker');
    const emojiSearch = document.getElementById('emojiSearch');
    const categoriesEl = document.getElementById('emojiCategories');
    const gridEl = document.getElementById('emojiGrid');
    const previewLarge = document.getElementById('previewLargeEmoji');
    const previewName = document.getElementById('previewName');
    const previewShortcode = document.getElementById('previewShortcode');
    const hasPreview = previewLarge && previewName && previewShortcode;

    let isOpen = false;
    let categoriesObserver = null;

    function openPicker() {
        if (!picker) return;
        picker.style.display = 'flex';
        isOpen = true;
        suppressOutsideEmojiCloseUntil = Date.now() + 120;
        if (typeof setLongPressEnabled === 'function') setLongPressEnabled(false);
        emojiData['🕒'] = recentEmojis;
        if (emojiSearch) emojiSearch.value = '';
        buildCategories();
        renderGrid(emojiData[activeCategory]);
        resetPreview();
        if (categoriesObserver) categoriesObserver.observe(categoriesEl, { attributes: true, subtree: true });
    }

    function closePicker() {
        if (!isOpen) {
            pendingReactionEmojiSelection = null;
            return;
        }
        picker.style.display = 'none';
        isOpen = false;
        pendingReactionEmojiSelection = null;
        if (typeof setLongPressEnabled === 'function') setLongPressEnabled(true);
        if (categoriesObserver) categoriesObserver.disconnect();
    }

    openSharedEmojiPicker = (onSelect) => {
        pendingReactionEmojiSelection = onSelect;
        if (!isOpen) {
            openPicker();
        } else {
            suppressOutsideEmojiCloseUntil = Date.now() + 120;
        }
    };

    const cancelAnyLongPress = () => {
        if (typeof cancelLongPress === 'function') cancelLongPress();
    };

    function resetPreview() {
        if (!hasPreview) return;
        previewLarge.textContent = '🎨';
        previewName.textContent = 'Pick an emoji...';
        previewShortcode.textContent = '';
    }

    function setPreview(emojiId) {
        if (!hasPreview) return;
        const meta = customEmojiMeta[emojiId];
        if (meta) {
            previewLarge.innerHTML = `<img src="emojis/${emojiId}.png" width="28" height="28" style="vertical-align:middle">`;
            previewName.textContent = meta.name;
            previewShortcode.textContent = `:${meta.shortcode}:`;
        } else {
            resetPreview();
        }
    }

    function reapplyActiveCategory() {
        document.querySelectorAll('.emoji-cat-btn').forEach(btn => {
            if (btn.textContent === activeCategory) {
                btn.classList.add('active');
            } else {
                btn.classList.remove('active');
            }
        });
    }

    function handleEmojiChosen(emojiId) {
        cancelAnyLongPress();
        if (pendingReactionEmojiSelection) {
            const selectReaction = pendingReactionEmojiSelection;
            pendingReactionEmojiSelection = null;
            selectReaction(emojiId);
            saveRecentEmoji(emojiId);
            closePicker();
            resetPreview();
            reapplyActiveCategory();
            return;
        }
        const input = document.getElementById('messageInput');
        const shortcode = `:${customEmojiMeta[emojiId].shortcode}:`;
        const pos = input.selectionStart;
        const val = input.value;
        input.value = val.slice(0, pos) + shortcode + val.slice(pos);
        input.selectionStart = input.selectionEnd = pos + shortcode.length;
        input.focus();
        input.dispatchEvent(new Event('input', { bubbles: true }));
        saveRecentEmoji(emojiId);
        resetPreview();
        reapplyActiveCategory();
    }

    function renderGrid(emojis) {
        gridEl.innerHTML = '';
        const heading = document.createElement('div');
        heading.className = 'emoji-group-title';
        heading.textContent = categoryTitles[activeCategory] || activeCategory;
        gridEl.appendChild(heading);
        const wrapper = document.createElement('div');
        wrapper.className = 'emoji-items-wrapper';

        if (!emojis || emojis.length === 0) {
            const placeholder = document.createElement('div');
            placeholder.className = 'emoji-empty-placeholder';
            placeholder.textContent = activeCategory === '🕒' ? 'No recent emojis yet.' : 'No emojis in this category.';
            gridEl.appendChild(placeholder);
            return;
        }

        emojis.forEach(emojiId => {
            const span = document.createElement('span');
            span.className = 'emoji-item';
            const img = document.createElement('img');
            img.src = `emojis/${emojiId}.png`;
            img.width = 30;
            img.height = 30;
            img.style.verticalAlign = 'middle';
            span.appendChild(img);

            const blockEvent = (e) => {
                e.stopPropagation();
                if (e.type === 'pointerdown') {
                    e.preventDefault();
                    cancelAnyLongPress();
                    if (span.hasPointerCapture && span.hasPointerCapture(e.pointerId)) {
                        span.releasePointerCapture(e.pointerId);
                    }
                }
            };
            span.addEventListener('pointerdown', (e) => {
                blockEvent(e);
                setPreview(emojiId);
            });
            span.addEventListener('pointerup', blockEvent);
            span.addEventListener('pointermove', blockEvent);
            span.addEventListener('pointerenter', (e) => {
                if (e.pointerType === 'mouse') setPreview(emojiId);
            });
            span.addEventListener('pointerleave', (e) => {
                if (e.pointerType === 'mouse') resetPreview();
            });
            span.addEventListener('click', (e) => {
                e.stopPropagation();
                e.preventDefault();
                handleEmojiChosen(emojiId);
            });
            span.addEventListener('pointerup', () => {
                setTimeout(reapplyActiveCategory, 10);
            });
            wrapper.appendChild(span);
        });
        gridEl.appendChild(wrapper);
        reapplyActiveCategory();
    }

    currentRenderGrid = renderGrid;

    function buildCategories() {
        categoriesEl.innerHTML = '';
        categoryIcons.forEach(icon => {
            if (icon !== '🕒' && (!emojiData[icon] || emojiData[icon].length === 0)) return;
            const btn = document.createElement('button');
            btn.className = 'emoji-cat-btn' + (icon === activeCategory ? ' active' : '');
            btn.textContent = icon;
            btn.title = categoryTitles[icon] || icon;
            btn.addEventListener('pointerdown', (e) => {
                e.stopPropagation();
                e.preventDefault();
                cancelAnyLongPress();
            });
            btn.addEventListener('click', () => {
                activeCategory = icon;
                reapplyActiveCategory();
                renderGrid(emojiData[icon]);
                resetPreview();
                if (emojiSearch) emojiSearch.value = '';
                cancelAnyLongPress();
            });
            categoriesEl.appendChild(btn);
        });
    }

    if (emojiSearch) {
        emojiSearch.removeAttribute('readonly');
        emojiSearch.style.pointerEvents = 'auto';

        const focusSearch = (e) => {
            e.stopPropagation();
            emojiSearch.focus();
        };
        emojiSearch.addEventListener('click', focusSearch);
        emojiSearch.addEventListener('touchstart', focusSearch);

        emojiSearch.addEventListener('pointerdown', (e) => {
            e.stopPropagation();
            e.preventDefault();
            cancelAnyLongPress();
        });
        emojiSearch.addEventListener('input', (e) => {
            const term = e.target.value.toLowerCase().trim();
            if (term === '') {
                renderGrid(emojiData[activeCategory]);
                return;
            }
            const results = customEmojis.filter(emoji =>
                emoji.name.toLowerCase().includes(term) ||
                emoji.shortcode.toLowerCase().includes(term)
            );
            const filteredIds = results.map(emoji => emoji.id);
            gridEl.innerHTML = '';
            const heading = document.createElement('div');
            heading.className = 'emoji-group-title';
            heading.textContent = 'Search Results';
            gridEl.appendChild(heading);
            if (filteredIds.length === 0) {
                const placeholder = document.createElement('div');
                placeholder.className = 'emoji-empty-placeholder';
                placeholder.textContent = 'No matching emojis.';
                gridEl.appendChild(placeholder);
                return;
            }
            const wrapper = document.createElement('div');
            wrapper.className = 'emoji-items-wrapper';
            filteredIds.forEach(emojiId => {
                const span = document.createElement('span');
                span.className = 'emoji-item';
                const img = document.createElement('img');
                img.src = `emojis/${emojiId}.png`;
                img.width = 30;
                img.height = 30;
                img.style.verticalAlign = 'middle';
                span.appendChild(img);
                const blockEvent = (e) => {
                    e.stopPropagation();
                    if (e.type === 'pointerdown') {
                        e.preventDefault();
                        cancelAnyLongPress();
                        if (span.hasPointerCapture && span.hasPointerCapture(e.pointerId)) {
                            span.releasePointerCapture(e.pointerId);
                        }
                    }
                };
                span.addEventListener('pointerdown', (e) => {
                    blockEvent(e);
                    setPreview(emojiId);
                });
                span.addEventListener('pointerup', blockEvent);
                span.addEventListener('pointermove', blockEvent);
                span.addEventListener('pointerenter', (e) => {
                    if (e.pointerType === 'mouse') setPreview(emojiId);
                });
                span.addEventListener('pointerleave', (e) => {
                    if (e.pointerType === 'mouse') resetPreview();
                });
                span.addEventListener('click', (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    handleEmojiChosen(emojiId);
                });
                span.addEventListener('pointerup', () => {
                    setTimeout(reapplyActiveCategory, 10);
                });
                wrapper.appendChild(span);
            });
            gridEl.appendChild(wrapper);
            reapplyActiveCategory();
        });
    }

    buildCategories();
    renderGrid(emojiData[activeCategory]);
    resetPreview();

    categoriesObserver = new MutationObserver((mutations) => {
        mutations.forEach((mutation) => {
            if (mutation.type === 'attributes' && mutation.attributeName === 'class') {
                const target = mutation.target;
                if (target.classList && !target.classList.contains('active') && target.textContent === activeCategory) {
                    target.classList.add('active');
                }
            }
        });
    });

    picker.addEventListener('pointerdown', (e) => {
        cancelAnyLongPress();
        if (picker.hasPointerCapture && picker.hasPointerCapture(e.pointerId)) {
            picker.releasePointerCapture(e.pointerId);
        }
    });

    emojiBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        cancelAnyLongPress();
        if (!isOpen) {
            openPicker();
        } else {
            closePicker();
        }
    });

    document.addEventListener('click', (e) => {
        if (Date.now() < suppressOutsideEmojiCloseUntil) return;
        if (
            isOpen &&
            !picker.contains(e.target) &&
            e.target !== emojiBtn &&
            !e.target.closest('#reactSelectedBtn, .reaction-add-btn')
        ) {
            closePicker();
        }
    });
}

// ---------- Settings Panel ----------
function setupSettings() {
    const settingsBtn = document.getElementById('settingsIconBtn');
    const settingsModal = document.getElementById('settingsModal');
    const closeSettingsBtn = document.getElementById('closeSettingsBtn');
    const fontSizeSelect = document.getElementById('fontSizeSelect');
    const themeSelect = document.getElementById('themeSelect');
    const enterToSendSelect = document.getElementById('enterToSendSelect');
    const settingsVersionSpan = document.getElementById('settingsVersion');
    const versionFooter = document.getElementById('versionNumber');

    const legacyReactionsToggle = document.getElementById('reactionsEnabledToggle');
    if (legacyReactionsToggle) {
        const legacyRow = legacyReactionsToggle.closest(
            '.setting-item, .setting-row, .setting-option'
        );

        if (legacyRow) {
            legacyRow.remove();
        } else {
            legacyReactionsToggle.remove();
        }
    }

    if (!settingsBtn || !settingsModal) return;

    function updateUI() {
        if (fontSizeSelect) {
            fontSizeSelect.value = settings.fontSize;
        }

        if (enterToSendSelect) {
            enterToSendSelect.value = settings.enterToSend ? 'on' : 'off';
        }

        if (settingsVersionSpan && versionFooter) {
            settingsVersionSpan.textContent = versionFooter.textContent;
        }

        if (themeSelect) {
            themeSelect.value =
                localStorage.getItem('roomgather_theme') || 'midnight';
        }
    }

    if (fontSizeSelect) {
        fontSizeSelect.addEventListener('change', (e) => {
            settings.fontSize = parseInt(e.target.value);
            saveSettings();
            applyFontSize();
        });
    }

    if (enterToSendSelect) {
        enterToSendSelect.addEventListener('change', (e) => {
            settings.enterToSend = e.target.value === 'on';
            saveSettings();
        });
    }

    if (themeSelect) {
        const headerTitle = document.querySelector('.header-left h1');
        const headerTagline = document.querySelector('.header-left .tagline');

        function updateHeaderTexts(theme) {
            if (!headerTitle || !headerTagline) return;

            if (theme === 'bluegather') {
                headerTitle.textContent = 'BLUEEEgather';
                headerTagline.textContent = 'RoOmS for blue, blue & blue';
            } else {
                headerTitle.textContent = 'Roomgather';
                headerTagline.textContent = 'Rooms for text, voice & more';
            }
        }

        function applyTheme(theme) {
            if (theme === 'midnight') {
                document.body.removeAttribute('data-theme');
            } else {
                document.body.setAttribute('data-theme', theme);
            }

            localStorage.setItem('roomgather_theme', theme);
            updateHeaderTexts(theme);
        }

        const savedTheme =
            localStorage.getItem('roomgather_theme') || 'midnight';

        applyTheme(savedTheme);

        themeSelect.addEventListener('change', (e) => {
            applyTheme(e.target.value);
        });
    }

    settingsBtn.addEventListener('click', () => {
        updateUI();
        settingsModal.style.display = 'flex';
    });

    if (closeSettingsBtn) {
        closeSettingsBtn.addEventListener('click', () => {
            settingsModal.style.display = 'none';
        });
    }

    window.addEventListener('click', (e) => {
        if (e.target === settingsModal) {
            settingsModal.style.display = 'none';
        }
    });
}

function isInteractionBlocked() {
    return !!(document.querySelector('.inline-edit-input') ||
        (document.getElementById('deleteModal') && document.getElementById('deleteModal').style.display === 'flex') ||
        (document.getElementById('settingsModal') && document.getElementById('settingsModal').style.display === 'flex') ||
        (document.getElementById('emojiPicker') && document.getElementById('emojiPicker').style.display === 'flex'));
}

function blockContextMenu(e) { e.preventDefault(); e.stopPropagation(); return false; }

function attachScrollCancel() {
    const mc = document.getElementById('messages');
    if (mc) { mc.removeEventListener('scroll', cancelLongPress); mc.addEventListener('scroll', cancelLongPress); }
}

function getSelectedMessageText(messageId) {
    const messageElement = document.querySelector(`.message[data-id="${messageId}"]`);
    const body = messageElement?.querySelector('.msg-text-body');
    const selection = window.getSelection();

    if (!body || !selection || selection.isCollapsed || !selection.toString().trim()) return null;

    try {
        const range = selection.getRangeAt(0);
        if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) return null;

        const rawText = selection.toString();
        const text = rawText.trim();
        const leadingTrim = rawText.length - rawText.trimStart().length;
        const startRange = document.createRange();
        startRange.selectNodeContents(body);
        startRange.setEnd(range.startContainer, range.startOffset);
        const start = startRange.toString().length + leadingTrim;
        const end = start + text.length;

        return { text, start, end };
    } catch (error) {
        return null;
    }
}

// ---------- context menu ----------
let activeMenu = null;

function showMessageMenu(x, y, messageId, currentText) {
    if (isInteractionBlocked()) return;
    closeMessageMenu();

    const msg = messages.find(m => m.id === messageId);
    const selectedQuote = getSelectedMessageText(messageId);
    const pinLabel = msg && msg.pinned ? 'Unpin' : 'Pin';
    const bookmarkLabel = msg && msg.bookmarked ? 'Unbookmark' : 'Bookmark';
    const reactionLabel = msg && msg.reactionsEnabled ? 'Disable Reactions' : 'Add Reaction';

    const menu = document.createElement('div');
    menu.className = 'context-menu';
    menu.innerHTML = `
        <div class="context-menu-item reply-item" data-id="${messageId}">
            <img src="icons/reply.png" width="20" height="20" alt="Reply">
            Reply
        </div>
        <div class="context-menu-item quote-item" data-id="${messageId}">
            <img src="icons/quote.png" width="20" height="20" alt="Quote">
            Quote
        </div>
        <div class="context-menu-item select-item" data-id="${messageId}">
            <img src="icons/select.png" width="20" height="20" alt="Select">
            Select
        </div>
        <div class="context-menu-item edit-item" data-id="${messageId}">
            <img src="icons/edit.png" width="20" height="20" alt="Edit">
            Edit
        </div>
        ${(msg && Array.isArray(msg.editHistory) && msg.editHistory.length > 0) ? `
        <div class="context-menu-item history-item" data-id="${messageId}">
            <img src="icons/edit_history.png" width="20" height="20" alt="Edit History">
            Edit History
        </div>` : ''}
        <div class="context-menu-item copy-item" data-id="${messageId}">
            <img src="icons/copy.png" width="20" height="20" alt="Copy">
            Copy
        </div>
        <div class="context-menu-item bookmark-item" data-id="${messageId}">
            <img src="icons/bookmark.png" width="20" height="20" alt="Bookmark">
            <span class="bookmark-label">${bookmarkLabel}</span>
        </div>
        <div class="context-menu-item pin-item" data-id="${messageId}">
            <img src="icons/pin.png" width="20" height="20" alt="Pin">
            <span class="pin-label">${pinLabel}</span>
        </div>
        <div class="context-menu-item reaction-toggle-item" data-id="${messageId}">
            <img class="reaction-menu-plus" src="icons/plus.png" alt="" aria-hidden="true">
            <span class="reaction-toggle-label">${reactionLabel}</span>
        </div>
        <div class="context-menu-item delete-item" data-id="${messageId}">
            <img src="icons/delete_red.png" width="20" height="20" alt="Delete">
            Delete
        </div>
    `;

    document.body.appendChild(menu);
    activeMenu = menu;

    const menuRect = menu.getBoundingClientRect();
    const menuWidth = menuRect.width;
    const menuHeight = menuRect.height;

    let finalX = x;
    let finalY = y;

    if (y + menuHeight > window.innerHeight) {
        finalY = y - menuHeight;
    }

    if (x + menuWidth > window.innerWidth) {
        finalX = x - menuWidth;
    }

    menu.style.left = `${Math.max(10, finalX)}px`;
    menu.style.top = `${Math.max(10, finalY)}px`;

    menu.querySelector('.reply-item').addEventListener('click', () => {
        const id = parseInt(menu.querySelector('.reply-item').getAttribute('data-id'));
        const text = messages.find(m => m.id === id)?.text || '';
        closeMessageMenu();
        showReplyIndicator(id, text);
    });

    menu.querySelector('.quote-item').addEventListener('click', () => {
        const id = parseInt(menu.querySelector('.quote-item').getAttribute('data-id'), 10);
        const originalText = messages.find(m => m.id === id)?.text || '';
        closeMessageMenu();

        if (selectedQuote) {
            openQuoteBar(id, selectedQuote.text, selectedQuote.start, selectedQuote.end);
        } else {
            openQuoteBar(id, originalText);
        }
    });

    menu.querySelector('.select-item').addEventListener('click', () => {
        const id = parseInt(menu.querySelector('.select-item').getAttribute('data-id'), 10);
        enterSelectionMode(id);
    });

    menu.querySelector('.edit-item').addEventListener('click', () => {
        const id = parseInt(menu.querySelector('.edit-item').getAttribute('data-id'));
        const originalText = messages.find(m => m.id === id)?.text || '';
        closeMessageMenu();
        startInlineEdit(id, originalText);
    });

    const historyItem = menu.querySelector('.history-item');
    if (historyItem) {
        historyItem.addEventListener('click', () => {
            const id = parseInt(historyItem.getAttribute('data-id'), 10);
            closeMessageMenu();
            openEditHistoryModal(id);
        });
    }

    menu.querySelector('.copy-item').addEventListener('click', () => {
        const id = parseInt(menu.querySelector('.copy-item').getAttribute('data-id'));
        const text = messages.find(m => m.id === id)?.text || '';
        if (text) navigator.clipboard.writeText(text);
        closeMessageMenu();
    });

    menu.querySelector('.bookmark-item').addEventListener('click', () => {
        const id = parseInt(menu.querySelector('.bookmark-item').getAttribute('data-id'));
        toggleBookmark(id);
        closeMessageMenu();
    });

    menu.querySelector('.pin-item').addEventListener('click', () => {
        const id = parseInt(menu.querySelector('.pin-item').getAttribute('data-id'));
        togglePin(id);
        closeMessageMenu();
    });

    menu.querySelector('.reaction-toggle-item').addEventListener('click', () => {
        const id = parseInt(menu.querySelector('.reaction-toggle-item').getAttribute('data-id'), 10);
        const targetMessage = messages.find(item => item.id === id);
        if (!targetMessage) { closeMessageMenu(); return; }

        targetMessage.reactionsEnabled = targetMessage.reactionsEnabled !== true;
        saveMessages();
        const messageElement = document.querySelector(`.message[data-id="${id}"]`);
        if (messageElement) renderReactionBar(targetMessage, messageElement);
        closeMessageMenu();
    });

    menu.querySelector('.delete-item').addEventListener('click', () => {
        const id = parseInt(menu.querySelector('.delete-item').getAttribute('data-id'));
        closeMessageMenu();
        showDeleteConfirmation(id);
    });

    const closeHandler = (event) => {
        if (activeMenu && !activeMenu.contains(event.target)) {
            closeMessageMenu();
        }
    };
    menuCloseHandler = closeHandler;
    setTimeout(() => {
        if (menuCloseHandler === closeHandler) {
            document.addEventListener('click', closeHandler);
            document.addEventListener('touchstart', closeHandler);
        }
    }, 0);
}

let menuCloseHandler = null;

function closeMessageMenu() {
    if (menuCloseHandler) {
        document.removeEventListener('click', menuCloseHandler);
        document.removeEventListener('touchstart', menuCloseHandler);
        menuCloseHandler = null;
    }
    if (activeMenu) { activeMenu.remove(); activeMenu = null; }
}

// ---------- delete modal ----------
let pendingDeleteId = null;
const deleteModal = document.getElementById('deleteModal');
const deleteCancelBtn = document.getElementById('deleteCancelBtn');
const deleteConfirmBtn = document.getElementById('deleteConfirmBtn');

function showDeleteConfirmation(id) { pendingDeleteId = id; deleteModal.style.display = 'flex'; }
function closeDeleteModal() { deleteModal.style.display = 'none'; pendingDeleteId = null; }

if (deleteCancelBtn) deleteCancelBtn.addEventListener('click', closeDeleteModal);
if (deleteConfirmBtn) deleteConfirmBtn.addEventListener('click', () => {
    if (pendingBatchDelete) {
        messages = messages.filter(m => !selectedMessageIds.has(m.id));
        if (messages.length === 0) nextId = 1;
        saveMessages();
        exitSelectionMode();
        closeDeleteModal();
        return;
    }
    if (pendingDeleteId !== null) {
        messages = messages.filter(m => m.id !== pendingDeleteId);
        if (messages.length === 0) nextId = 1;
        saveMessages(); displayMessages(); closeDeleteModal();
    }
});
window.addEventListener('click', (e) => { if (e.target === deleteModal) closeDeleteModal(); });

// ---------- pinning ----------
function togglePin(messageId) {
    const msg = messages.find(m => m.id === messageId);
    if (!msg) return;
    msg.pinned = !msg.pinned;
    delete msg.pinnedAt;
    delete msg.pinnedTime;
    delete msg.lastPinnedAt;
    delete msg.lastPinnedTime;
    saveMessages();
    displayMessages();
}

function renderPinnedBar() {
    const pinnedBar = document.getElementById('pinnedBar');
    const pinnedHeader = document.getElementById('pinnedHeader');
    const pinnedToggle = document.getElementById('pinnedToggle');
    const pinnedCount = document.getElementById('pinnedCount');
    const pinnedList = document.getElementById('pinnedList');

    if (!pinnedBar || !pinnedHeader || !pinnedCount || !pinnedList) return;

    const pinnedMessages = messages.filter(m => m.pinned);

    pinnedCount.textContent = pinnedMessages.length;
    pinnedList.innerHTML = '';

    if (pinnedMessages.length === 0) {
        pinnedBar.classList.remove('visible');
        return;
    }

    pinnedBar.classList.add('visible');

    if (!pinnedBar.dataset.initialized) {
        pinnedBar.classList.add('collapsed');
        pinnedBar.dataset.initialized = 'true';
    }

    if (pinnedToggle) {
        pinnedToggle.textContent = pinnedBar.classList.contains('collapsed') ? '▾' : '▴';
    }

    pinnedMessages.forEach(m => {
        const item = document.createElement('div');
        item.className = 'pinned-item';
        item.dataset.id = m.id;

        const escaped = escapeHtml(m.text);
        const formatted = applyFormatting(escaped, m.id);
        const rendered = renderCustomEmojis(formatted);

        const pinDateText = formatMessageDate(m.fullDate, m.time);
        item.innerHTML = `
            <span class="pinned-text">${rendered}</span>
            <span class="pinned-date">${escapeHtml(pinDateText)}</span>
        `;

        item.addEventListener('click', (e) => {
            if (e.target.closest('a')) return;

            const messageElement = document.querySelector(
                `.message[data-id="${m.id}"]`
            );

            if (!messageElement) return;

            messageElement.scrollIntoView({
                behavior: 'smooth',
                block: 'center'
            });

            messageElement.classList.add('highlight-message');

            setTimeout(() => {
                messageElement.classList.remove('highlight-message');
            }, 1500);
        });

        pinnedList.appendChild(item);
    });

    if (!pinnedHeader.dataset.wired) {
        pinnedHeader.dataset.wired = 'true';

        pinnedHeader.addEventListener('click', () => {
            pinnedBar.classList.toggle('collapsed');

            if (pinnedToggle) {
                pinnedToggle.textContent =
                    pinnedBar.classList.contains('collapsed') ? '▾' : '▴';
            }
        });
    }
}

// ---------- Bookmarking ----------
function toggleBookmark(messageId) {
    const msg = messages.find(m => m.id === messageId);
    if (!msg) return;
    msg.bookmarked = !msg.bookmarked;
    if (msg.bookmarked) {
        const stamp = getCurrentFullTimestamp();
        if (!msg.bookmarkedAt) {
            msg.bookmarkedAt = stamp.fullDate;
            msg.bookmarkedTime = stamp.time;
        }
        msg.lastBookmarkedAt = stamp.fullDate;
        msg.lastBookmarkedTime = stamp.time;
    } else {
        delete msg.bookmarkedAt;
        delete msg.bookmarkedTime;
        delete msg.lastBookmarkedAt;
        delete msg.lastBookmarkedTime;
    }
    saveMessages();
    displayMessages();
}

function setupBookmarks() {
    const bookmarksModal = document.getElementById('bookmarksModal');
    const bookmarksList = document.getElementById('bookmarksList');
    const bookmarksBtn = document.getElementById('bookmarksIconBtn');
    const closeBookmarksBtn = document.getElementById('closeBookmarksBtn');

    if (!bookmarksModal || !bookmarksList) return;

    function renderBookmarks() {
        bookmarksList.innerHTML = '';

        const bookmarkedMessages = messages.filter(m => m.bookmarked);

        if (bookmarkedMessages.length === 0) {
            bookmarksList.innerHTML = '<p class="empty-bookmarks">No bookmarked messages yet.</p>';
            return;
        }

        bookmarkedMessages.forEach(m => {
            const item = document.createElement('div');
            item.className = 'bookmark-item';
            item.setAttribute('data-id', m.id);

            const escaped = escapeHtml(m.text || '');
            const formatted = applyFormatting(escaped, m.id);
            const rendered = renderCustomEmojis(formatted);

            item.innerHTML = `
                <div class="bookmark-message">${rendered}</div>
                <div class="bookmark-date">
                    ${escapeHtml(
                        m.bookmarkedAt
                            ? (() => {
                                const firstStr = formatMessageDate(m.bookmarkedAt, m.bookmarkedTime || m.time);
                                const latestAt = m.lastBookmarkedAt || m.bookmarkedAt;
                                const latestTime = m.lastBookmarkedTime || m.bookmarkedTime || m.time;
                                const latestStr = formatMessageDate(latestAt, latestTime);
                                return latestStr !== firstStr
                                    ? `Bookmarked ${firstStr} · latest ${latestStr}`
                                    : `Bookmarked ${firstStr}`;
                            })()
                            : formatMessageDate(m.fullDate, m.time)
                    )}
                </div>
            `;

            item.addEventListener('click', (e) => {
                if (e.target.closest('a, .spoiler')) return;

                bookmarksModal.style.display = 'none';

                const messageElement = document.querySelector(
                    `.message[data-id="${m.id}"]`
                );

                if (messageElement) {
                    messageElement.scrollIntoView({
                        behavior: 'smooth',
                        block: 'center'
                    });

                    messageElement.classList.add('highlight-message');

                    setTimeout(() => {
                        messageElement.classList.remove('highlight-message');
                    }, 1500);
                }
            });

            bookmarksList.appendChild(item);
        });
    }

    if (bookmarksBtn) {
        bookmarksBtn.addEventListener('click', () => {
            closeMessageMenu();
            renderBookmarks();
            bookmarksModal.style.display = 'flex';
        });
    }

    if (closeBookmarksBtn) {
        closeBookmarksBtn.addEventListener('click', () => {
            bookmarksModal.style.display = 'none';
        });
    }

    window.addEventListener('click', (e) => {
        if (e.target === bookmarksModal) bookmarksModal.style.display = 'none';
    });
}

// ---------- inline edit ----------
function startInlineEdit(messageId, originalText) {
    const messageDiv = document.querySelector(`.message[data-id='${messageId}']`);
    if (!messageDiv) return;

    const msgTextSpan = messageDiv.querySelector('.msg-text-body');
    if (!msgTextSpan || msgTextSpan.querySelector('.inline-edit-input')) return;

    msgTextSpan.innerHTML = `
        <textarea class="inline-edit-input"></textarea>
        <div class="inline-edit-controls">
            <button class="inline-edit-ok">OK</button>
            <button class="inline-edit-cancel">Cancel</button>
        </div>
    `;

    const input = msgTextSpan.querySelector('.inline-edit-input');
    const okBtn = msgTextSpan.querySelector('.inline-edit-ok');
    const cancelBtn = msgTextSpan.querySelector('.inline-edit-cancel');

    input.value = originalText;

    function resizeEditInput() {
        const previousScrollTop = input.scrollTop;

        input.style.height = 'auto';
        input.style.height = input.scrollHeight + 'px';

        input.scrollTop = previousScrollTop;
    }

    resizeEditInput();

    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);

    input.addEventListener('input', resizeEditInput);

    const finishEdit = (save) => {
        if (save) {
            const newText = input.value.trim();

            if (newText && newText !== originalText) {
                const msg = messages.find(m => m.id === messageId);

                if (msg) {
                    const stamp = getCurrentFullTimestamp();
                    msg.editHistory = Array.isArray(msg.editHistory) ? msg.editHistory : [];
                    if (msg.editHistory.length === 0) {
                        msg.editHistory.push({
                            text: msg.fullDate ? msg.text : originalText,
                            editedAt: msg.fullDate || stamp.fullDate,
                            time: msg.time || stamp.time,
                            initial: true
                        });
                    }
                    msg.editHistory.push({
                        text: normalizeEmojiShortcodes(newText),
                        editedAt: stamp.fullDate,
                        time: stamp.time
                    });
                    msg.text = normalizeEmojiShortcodes(newText);
                    msg.edited = true;
                    saveMessages();
                    displayMessages();
                    return;
                }
            }
        }

        displayMessages();
    };

    okBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        finishEdit(true);
    });

    cancelBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        finishEdit(false);
    });
}

// ---------- add message ----------
function addMessage(text) {
    if (!text.trim()) return;
    const normalizedText = normalizeEmojiShortcodes(text);
    const { fullDate, time } = getCurrentFullTimestamp();
    const newMsg = { id: nextId++, text: normalizedText, fullDate, time, edited: false };
    if (pendingReply) {
        newMsg.replyTo = { id: pendingReply.id, text: normalizeEmojiShortcodes(pendingReply.text) };
        if (pendingReply.quotedText) {
            newMsg.quotedText = normalizeEmojiShortcodes(pendingReply.quotedText);
            if (Number.isInteger(pendingReply.quoteStart) && Number.isInteger(pendingReply.quoteEnd)) {
                newMsg.quoteStart = pendingReply.quoteStart;
                newMsg.quoteEnd = pendingReply.quoteEnd;
            }
        }
        cancelReply();
    }
    if (pendingQuote) {
        newMsg.quote = {
            id: pendingQuote.id,
            text: normalizeEmojiShortcodes(pendingQuote.text),
            ...(Number.isInteger(pendingQuote.quoteStart) && Number.isInteger(pendingQuote.quoteEnd)
                ? { quoteStart: pendingQuote.quoteStart, quoteEnd: pendingQuote.quoteEnd }
                : {})
        };
        cancelQuote();
    }
    messages.push(newMsg);
    saveMessages();
    displayMessages();
    const input = document.getElementById('messageInput');
    if (input) {
        input.value = '';
        localStorage.removeItem('roomgather_draft');
        updateCharCounter();

        input.style.height = '40px';
        input.style.overflowY = 'hidden';

        input.focus();
    }
}

// ---------- admin access ----------
let adminPressTimer = null, adminTouchStart = null;
const versionFooter = document.getElementById('versionNumber');
if (versionFooter) {
    versionFooter.style.cursor = 'default';
    versionFooter.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        adminTouchStart = { x: e.clientX, y: e.clientY };
        adminPressTimer = setTimeout(() => { window.location.href = 'admin.html'; adminPressTimer = null; }, LONG_PRESS_MS);
    });
    versionFooter.addEventListener('pointermove', (e) => {
        if (!adminPressTimer || !adminTouchStart) return;
        if (Math.abs(e.clientX - adminTouchStart.x) > 10 || Math.abs(e.clientY - adminTouchStart.y) > 10) {
            clearTimeout(adminPressTimer); adminPressTimer = null; adminTouchStart = null;
        }
    });
    versionFooter.addEventListener('pointerup', () => { if (adminPressTimer) clearTimeout(adminPressTimer); adminPressTimer = null; adminTouchStart = null; });
    versionFooter.addEventListener('pointercancel', () => { if (adminPressTimer) clearTimeout(adminPressTimer); adminPressTimer = null; adminTouchStart = null; });
    versionFooter.addEventListener('contextmenu', (e) => e.preventDefault());
}

// ---------- send button & input auto-resize ----------
const sendBtn = document.getElementById('sendBtn');
const messageInputElem = document.getElementById('messageInput');

function resizeMainInput() {
    messageInputElem.style.height = 'auto';
    const scrollH = messageInputElem.scrollHeight;
    const maxH = 120;

    if (messageInputElem.value === '' || scrollH <= 40) {
        messageInputElem.style.height = '40px';
        messageInputElem.style.overflowY = 'hidden';
    } else {
        messageInputElem.style.height = Math.min(scrollH, maxH) + 'px';
        messageInputElem.style.overflowY = scrollH > maxH ? 'auto' : 'hidden';
    }
}

if (messageInputElem) {
    const savedDraft = localStorage.getItem('roomgather_draft');
    if (savedDraft) {
        messageInputElem.value = savedDraft;
        updateCharCounter();
        resizeMainInput();
    }

    messageInputElem.addEventListener('input', (e) => {
        localStorage.setItem('roomgather_draft', e.target.value);
        updateCharCounter();
        resizeMainInput();
    });
}

function handleSend() {
    if (messageInputElem && messageInputElem.value.trim() !== '') {
        addMessage(messageInputElem.value);
    }
}

if (sendBtn) sendBtn.addEventListener('click', handleSend);

if (messageInputElem) {
    messageInputElem.addEventListener('keydown', (e) => {
        if (!settings.enterToSend) return;
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            handleSend();
        }
    });
}

// ---------- export chat ----------
function exportChat() {
    const lines = messages.map(m => {
        const date = new Date(m.fullDate);
        const stamp = isNaN(date) ? m.time : date.toLocaleString();
        let line = `[${stamp}] User: ${m.text}`;
        if (m.replyTo) {
            line = `[${stamp}] User (replying to "${(m.replyTo.text || '').replace(/\s+/g, ' ')}"): ${m.text}`;
        }
        if (m.quote && m.quote.text) {
            line += ` [quoted: "${String(m.quote.text).replace(/\s+/g, ' ')}"]`;
        }
        if (m.edited) line += ' (edited)';
        return line;
    });

    const blob = new Blob([lines.join('\n\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'roomgather-chat.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

document.getElementById('settingsExportBtn')?.addEventListener('click', exportChat);

// ---------- selection menu ----------
let selectionMenu = null;

function createSelectionMenu() {
    if (selectionMenu) selectionMenu.remove();
    const menu = document.createElement('div');
    menu.className = 'selection-menu';
    menu.innerHTML = `
        <div class="selection-menu-item copy-btn">
            <img src="icons/copy.png" width="16" height="16" alt="Copy"> Copy
        </div>
        <span class="selection-menu-sep">|</span>
        <div class="selection-menu-item cut-btn">
            <img src="icons/cut.png" width="16" height="16" alt="Cut"> Cut
        </div>
        <span class="selection-menu-sep">|</span>
        <div class="selection-menu-item paste-btn">
            <img src="icons/paste.png" width="16" height="16" alt="Paste"> Paste
        </div>
        <span class="selection-menu-sep">|</span>
        <div class="selection-menu-item select-all-btn">
            <img src="icons/select_all.png" width="16" height="16" alt="Select All"> Select All
        </div>
    `;
    menu.addEventListener('mousedown', (e) => e.preventDefault());
    menu.addEventListener('pointerdown', (e) => e.stopPropagation());
    document.body.appendChild(menu);
    selectionMenu = menu;
    return menu;
}

function positionSelectionMenu(inputElement) {
    if (!selectionMenu) return;
    const { selectionStart, selectionEnd } = inputElement;
    if (selectionStart === selectionEnd) {
        if (selectionMenu) selectionMenu.style.display = 'none';
        return;
    }
    const mirror = document.createElement('div');
    mirror.style.position = 'absolute';
    mirror.style.whiteSpace = 'pre';
    mirror.style.font = window.getComputedStyle(inputElement).font;
    mirror.style.padding = window.getComputedStyle(inputElement).padding;
    mirror.style.border = window.getComputedStyle(inputElement).border;
    mirror.style.visibility = 'hidden';
    mirror.textContent = inputElement.value.substring(0, selectionStart);
    document.body.appendChild(mirror);
    const startWidth = mirror.getBoundingClientRect().width;
    document.body.removeChild(mirror);
    const inputRect = inputElement.getBoundingClientRect();
    let left = inputRect.left + startWidth;
    let top = inputRect.top - 40;
    selectionMenu.style.display = 'flex';
    left = Math.max(8, Math.min(left, window.innerWidth - selectionMenu.offsetWidth - 8));
    top = Math.max(8, top);
    selectionMenu.style.left = `${left}px`;
    selectionMenu.style.top = `${top}px`;
}

function hideSelectionMenu() {
    if (selectionMenu) selectionMenu.style.display = 'none';
}

function handleSelection() {
    const input = document.getElementById('messageInput');
    if (!input || document.activeElement !== input) {
        hideSelectionMenu();
        return;
    }
    if (input.selectionStart !== input.selectionEnd) {
        if (!selectionMenu) createSelectionMenu();
        positionSelectionMenu(input);
    } else {
        hideSelectionMenu();
    }
}

function setupSelectionMenu() {
    const input = document.getElementById('messageInput');
    if (!input) return;
    input.addEventListener('select', handleSelection);
    input.addEventListener('click', () => setTimeout(handleSelection, 10));
    input.addEventListener('keyup', handleSelection);
    document.addEventListener('selectionchange', handleSelection);
    document.addEventListener('click', (e) => {
        if (selectionMenu && !selectionMenu.contains(e.target) && e.target !== input) {
            hideSelectionMenu();
        }
    });
    document.body.addEventListener('click', (e) => {
        const target = e.target.closest('.selection-menu-item');
        if (!target) return;
        const input = document.getElementById('messageInput');
        if (!input) return;
        const start = input.selectionStart;
        const end = input.selectionEnd;
        if (target.classList.contains('copy-btn')) {
            const text = input.value.substring(start, end);
            navigator.clipboard.writeText(text);
        } else if (target.classList.contains('cut-btn')) {
            const text = input.value.substring(start, end);
            navigator.clipboard.writeText(text);
            const newValue = input.value.substring(0, start) + input.value.substring(end);
            input.value = newValue;
            input.setSelectionRange(start, start);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            handleSelection();
        } else if (target.classList.contains('paste-btn')) {
            navigator.clipboard.readText().then(clipText => {
                const newValue = input.value.substring(0, start) + clipText + input.value.substring(end);
                input.value = newValue;
                const newPos = start + clipText.length;
                input.setSelectionRange(newPos, newPos);
                input.dispatchEvent(new Event('input', { bubbles: true }));
                handleSelection();
            }).catch(() => {});
        } else if (target.classList.contains('select-all-btn')) {
            input.select();
            handleSelection();
        }
        e.stopPropagation();
    });
}

// ---------- Reply / exact quote navigation ----------
function createTextRangeAtOffsets(root, start, end) {
    if (!root || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) return null;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let total = 0;
    let node;
    while ((node = walker.nextNode())) {
        const length = node.nodeValue.length;
        nodes.push({ node, start: total, end: total + length });
        total += length;
    }
    if (end > total) return null;

    const locate = (offset, isEnd) => {
        for (let i = 0; i < nodes.length; i++) {
            const item = nodes[i];
            if (offset < item.end || (isEnd && offset === item.end)) {
                return { node: item.node, offset: Math.max(0, Math.min(item.node.nodeValue.length, offset - item.start)) };
            }
        }
        const last = nodes[nodes.length - 1];
        return last ? { node: last.node, offset: last.node.nodeValue.length } : null;
    };

    const a = locate(start, false);
    const b = locate(end, true);
    if (!a || !b) return null;
    const range = document.createRange();
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    return range;
}

function jumpToRepliedMessage(messageId, quoteStart = null, quoteEnd = null) {
    if (messageId === undefined || messageId === null || messageId === '') return;

    const target = Array.from(document.querySelectorAll('.message[data-id]'))
        .find(element => element.dataset.id === String(messageId));
    if (!target) return;

    target.scrollIntoView({ behavior: 'smooth', block: 'center' });

    const body = target.querySelector('.msg-text-body');
    const exactRange = body && Number.isInteger(quoteStart) && Number.isInteger(quoteEnd)
        ? createTextRangeAtOffsets(body, quoteStart, quoteEnd) : null;

    if (exactRange && window.CSS?.highlights && window.Highlight) {
        const highlightName = 'roomgather-exact-quote';
        window.CSS.highlights.set(highlightName, new Highlight(exactRange));
        window.clearTimeout(window.roomgatherQuoteHighlightTimer);
        window.roomgatherQuoteHighlightTimer = window.setTimeout(() => {
            window.CSS?.highlights?.delete(highlightName);
        }, 1800);
    } else {
        target.classList.remove('highlight-message');
        void target.offsetWidth;
        target.classList.add('highlight-message');
        window.setTimeout(() => target.classList.remove('highlight-message'), 1500);
    }
}

function setupReplyPreviewNavigation() {
    document.addEventListener('click', (event) => {
        if (event.target.closest('a')) return;

        const preview = event.target.closest('.message-reply-preview, #replyPreviewText');
        if (!preview) return;

        const messageId = preview.dataset.replyToId;
        if (messageId === undefined) return;

        event.preventDefault();
        const quoteStart = preview.dataset.quoteStart === undefined ? null : Number(preview.dataset.quoteStart);
        const quoteEnd = preview.dataset.quoteEnd === undefined ? null : Number(preview.dataset.quoteEnd);
        jumpToRepliedMessage(messageId, quoteStart, quoteEnd);
    });

    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const preview = event.target.closest('.message-reply-preview');
        if (!preview) return;

        event.preventDefault();
        const quoteStart = preview.dataset.quoteStart === undefined ? null : Number(preview.dataset.quoteStart);
        const quoteEnd = preview.dataset.quoteEnd === undefined ? null : Number(preview.dataset.quoteEnd);
        jumpToRepliedMessage(preview.dataset.replyToId, quoteStart, quoteEnd);
    });
}

// ---------- Edit History ----------
function openEditHistoryModal(messageId) {
    const modal = document.getElementById('editHistoryModal');
    const list = document.getElementById('editHistoryList');
    if (!modal || !list) return;

    const msg = messages.find(m => m.id === messageId);
    list.innerHTML = '';

    if (!msg) {
        list.innerHTML = '<p class="edit-history-empty">Message not found.</p>';
        modal.style.display = 'flex';
        return;
    }

    const history = Array.isArray(msg.editHistory) ? msg.editHistory : [];
    if (history.length === 0) {
        list.innerHTML = `<p class="edit-history-empty">Earlier revisions were not recorded for this message.</p>`;
        modal.style.display = 'flex';
        return;
    }

    const entries = [...history].reverse();
    entries.forEach((entry, idx) => {
        const isCurrent = idx === 0;
        const isOriginal = Boolean(entry.initial);
        const card = document.createElement('div');
        card.className = 'edit-history-entry' + (isCurrent ? ' is-current' : '');

        const label = isCurrent ? 'Current' : (isOriginal ? 'Original' : `Revision ${entries.length - idx}`);
        const stampText = entry.editedAt ? formatMessageDate(entry.editedAt, entry.time || '') : (entry.time || '');
        const renderedText = renderMessageHtml(entry.text, `${msg.id}-hist-${idx}`);

        card.innerHTML = `
            <div class="edit-history-meta">
                <span class="edit-history-label">${escapeHtml(label)}</span>
                <span>${escapeHtml(stampText)}</span>
            </div>
            <div class="edit-history-text">${renderedText}</div>
        `;
        list.appendChild(card);
    });

    modal.style.display = 'flex';
}

function setupEditHistory() {
    const modal = document.getElementById('editHistoryModal');
    const closeBtn = document.getElementById('closeEditHistoryBtn');

    if (closeBtn && modal) {
        closeBtn.addEventListener('click', () => {
            modal.style.display = 'none';
        });
    }

    if (modal) {
        window.addEventListener('click', (e) => {
            if (e.target === modal) modal.style.display = 'none';
        });
    }

    document.addEventListener('click', (e) => {
        const mark = e.target.closest('.edited-mark');
        if (!mark) return;
        e.stopPropagation();
        const id = parseInt(mark.dataset.id, 10);
        if (!Number.isNaN(id)) openEditHistoryModal(id);
    });

    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const mark = e.target.closest('.edited-mark');
        if (!mark) return;
        e.preventDefault();
        const id = parseInt(mark.dataset.id, 10);
        if (!Number.isNaN(id)) openEditHistoryModal(id);
    });
}

// ---------- initialization ----------
document.addEventListener('DOMContentLoaded', function() {
    setupSearch();
    setupEmojiPicker();
    setupSettings();
    setupSelectionMenu();
    updateCharCounter();
    applyFontSize();
    displayMessages();
    renderPinnedBar();
    setupBookmarks();
    setupEditHistory();
    setupReplyPreviewNavigation();
    setupJumpToPresent();
});
