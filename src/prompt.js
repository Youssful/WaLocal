import fs from 'node:fs';
import path from 'node:path';

export const OFF_TOPIC_IGNORE_TOKEN = '[[IGNORE_OFF_TOPIC]]';

function atomicWriteText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Parse few-shot pairs from examples.md.
 * Supports "User:" / "Me:" as well as Arabic "المرسل:" / "أنا:".
 */
export function parseExamplePairs(markdown) {
  if (!markdown || typeof markdown !== 'string') return [];
  const pairs = [];
  const lines = markdown.split(/\r?\n/);
  let currentUser = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const userMatch = line.match(/^(?:User|المرسل|هو|صديق)\s*:\s*(.+)$/i);
    if (userMatch) {
      currentUser = userMatch[1].trim();
      continue;
    }

    const meMatch = line.match(/^(?:Me|Assistant|أنا|انا|الرد)\s*:\s*(.+)$/i);
    if (meMatch && currentUser) {
      pairs.push({ user: currentUser, assistant: meMatch[1].trim() });
      currentUser = null;
    }
  }
  return pairs;
}

export function serializeExamplePairs(pairs) {
  const header = '# أمثلة على أسلوب ردي (Few-Shot Examples)\n';
  if (!Array.isArray(pairs) || pairs.length === 0) return header;
  const blocks = pairs
    .filter((p) => p && p.user && p.assistant)
    .map((p) => `User: ${String(p.user).replace(/\r?\n/g, ' ').trim()}\nMe: ${String(p.assistant).replace(/\r?\n/g, ' ').trim()}`);
  return `${header}\n${blocks.join('\n\n')}\n`;
}

export class PromptManager {
  constructor({ rootDir, logger, config = null }) {
    this.stylePath = path.join(rootDir, 'style.md');
    this.examplesPath = path.join(rootDir, 'examples.md');
    this.logger = logger;
    this.config = config;
    this.styleText = '';
    this.examplesRaw = '';
    this.examplePairs = [];
    this.watchers = [];
    this._reloadTimers = new Map();

    this.reload();
  }

  reload() {
    try {
      this.styleText = fs.existsSync(this.stylePath)
        ? fs.readFileSync(this.stylePath, 'utf8').trim()
        : '';
    } catch (err) {
      this.logger?.warn(`Failed to read style.md: ${err.message}`);
    }

    try {
      this.examplesRaw = fs.existsSync(this.examplesPath)
        ? fs.readFileSync(this.examplesPath, 'utf8').trim()
        : '';
      this.examplePairs = parseExamplePairs(this.examplesRaw);
    } catch (err) {
      this.logger?.warn(`Failed to read examples.md: ${err.message}`);
    }
  }

  saveStyle(content) {
    const clean = String(content ?? '').replace(/\r\n/g, '\n');
    atomicWriteText(this.stylePath, clean.endsWith('\n') ? clean : `${clean}\n`);
    this.reload();
    return this.styleText;
  }

  saveExamples(content) {
    const clean = String(content ?? '').replace(/\r\n/g, '\n');
    atomicWriteText(this.examplesPath, clean.endsWith('\n') ? clean : `${clean}\n`);
    this.reload();
    return { examplesRaw: this.examplesRaw, examplePairs: this.examplePairs };
  }

  addExamplePair(userText, meText) {
    const u = String(userText || '').replace(/\r?\n/g, ' ').trim();
    const m = String(meText || '').replace(/\r?\n/g, ' ').trim();
    if (!u || !m) return null;
    const base = this.examplesRaw ? `${this.examplesRaw.trimEnd()}\n\n` : '# أمثلة على أسلوب ردي\n\n';
    const updated = `${base}User: ${u}\nMe: ${m}\n`;
    return this.saveExamples(updated);
  }

  removeExamplePair(index) {
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.examplePairs.length) return null;
    const next = this.examplePairs.filter((_, i) => i !== idx);
    return this.saveExamples(serializeExamplePairs(next));
  }

  startWatching() {
    for (const filePath of [this.stylePath, this.examplesPath]) {
      const dir = path.dirname(filePath);
      const base = path.basename(filePath);
      try {
        const watcher = fs.watch(dir, (eventType, filename) => {
          if (filename && filename !== base) return;
          clearTimeout(this._reloadTimers.get(base));
          const timer = setTimeout(() => {
            this.reload();
            this.logger?.info(`Hot-reloaded ${base}`);
          }, 250);
          this._reloadTimers.set(base, timer);
        });
        this.watchers.push(watcher);
      } catch (err) {
        this.logger?.warn(`Could not watch ${base} for hot-reload: ${err.message}`);
      }
    }
  }

  stopWatching() {
    for (const timer of this._reloadTimers.values()) clearTimeout(timer);
    this._reloadTimers.clear();
    for (const watcher of this.watchers) {
      try {
        watcher.close();
      } catch {
        // Ignore close error
      }
    }
    this.watchers = [];
  }

  /**
   * @param {{
   *   incomingText: string,
   *   imageDataUrls?: string[],
   *   attachments?: Array<{ url: string, label?: string }>,
   *   quotedContext?: {
   *     senderName?: string,
   *     kind?: string,
   *     text?: string,
   *     fileName?: string,
   *     durationSec?: number,
   *     isGif?: boolean,
   *     hasVisual?: boolean,
   *   } | null,
   *   history?: Array<{ role: string, text: string, senderName?: string }>,
   *   summary?: string,
   *   contactNote?: string | null,
   *   styleOverride?: string | null,
   *   persona?: {
   *     displayName?: string,
   *     description?: string,
   *     topic?: string,
   *     stayOnTopic?: boolean,
   *     offTopicBehavior?: string,
   *     replyLength?: string,
   *     emojiUsage?: string,
   *     languageMode?: string,
   *   } | null,
   *   isGroup?: boolean,
   *   groupContext?: Array<{
   *     senderName: string,
   *     senderKey?: string,
   *     text: string,
   *     isFromOwner?: boolean,
   *     replyToName?: string,
   *     replyToPreview?: string,
   *   }>,
   *   senderName?: string | null,
   *   targetSenderKey?: string | null,
   *   agentConfig?: {
   *     allowReactions?: boolean,
   *     allowSilent?: boolean,
   *     allowAiSplit?: boolean,
   *     maxAiSplitMessages?: number,
   *   } | null,
   * }} params
   */
  buildMessages({
    incomingText,
    imageDataUrls = [],
    attachments = [],
    quotedContext = null,
    history = [],
    summary = '',
    contactNote = null,
    styleOverride = null,
    persona = null,
    isGroup = false,
    groupContext = [],
    senderName = null,
    targetSenderKey = null,
    agentConfig = null,
  }) {
    const activePersona = persona || this.config?.persona || {};
    const activeAgent = agentConfig || this.config?.agent || {};

    const lengthRuleMap = {
      very_short: 'Keep replies ultra-short: 2 to 8 words, 1 crisp line like quick WhatsApp texting.',
      short: 'Keep replies short, casual, and natural like a real human texting on WhatsApp (usually 1-2 short sentences).',
      medium: 'Give clear, natural WhatsApp replies in 2-4 concise sentences when helpful, without writing long essays.',
    };
    const emojiRuleMap = {
      none: 'Do NOT use any emojis in your replies.',
      few: 'Use emojis sparingly (at most 1 emoji occasionally when natural).',
      many: 'Feel free to use expressive, natural emojis regularly to keep the tone warm.',
    };
    const languageRule =
      activePersona.languageMode === 'egyptian'
        ? 'Always reply in natural, informal Egyptian Arabic dialect (عامية مصرية), even if the sender writes in another language or formal Arabic.'
        : 'Reply in the exact language and dialect the sender used (defaulting to natural Egyptian Arabic if unclear).';

    const systemParts = [
      'You are replying to WhatsApp messages on behalf of the phone owner.',
      ...(activePersona.displayName ? [`Your display name / persona name is: ${activePersona.displayName}.`] : []),
      'Core rules:',
      `- ${languageRule}`,
      `- ${lengthRuleMap[activePersona.replyLength] || lengthRuleMap.short}`,
      `- ${emojiRuleMap[activePersona.emojiUsage] || emojiRuleMap.few}`,
      '- Never use markdown formatting, bullet lists, or robotic sign-offs unless explicitly needed.',
      // NON-CONFIGURABLE HONESTY RULE: always enforced regardless of persona settings
      '- MANDATORY HONESTY RULE: Never volunteer or mention that you are an AI, assistant, or bot on your own. However, if someone sincerely and directly asks whether they are talking to an AI or a bot, you MUST answer honestly and briefly that you are an AI auto-reply assistant helping the owner.',
      '- Never invent concrete promises, appointments, or financial commitments you are unsure about; say you will check and get back to them.',
      '- When images, stickers, or video frames are attached, inspect them carefully and react naturally to what you actually see (text inside memes/stickers, expressions, scenes, objects). Never claim you cannot see an attached image/sticker/video frame when one is provided.',
    ];

    if (activePersona.description) {
      systemParts.push(`\n## Personality Description\n${activePersona.description}`);
    }

    if (this.styleText) {
      systemParts.push(`\n## Owner Texting Style\n${this.styleText}`);
    }

    if (activePersona.topic) {
      systemParts.push(`\n## Conversation Topic & Context\n${activePersona.topic}`);
    }

    if (activePersona.stayOnTopic) {
      const behavior = activePersona.offTopicBehavior || 'check_later';
      if (behavior === 'ignore') {
        systemParts.push(
          `\n## Topic Boundary (STRICT)\nIf the incoming message is clearly unrelated to the Conversation Topic & Context above, output ONLY the exact token ${OFF_TOPIC_IGNORE_TOKEN} and nothing else.`
        );
      } else if (behavior === 'brief') {
        systemParts.push(
          '\n## Topic Boundary\nKeep the conversation centered on the Topic & Context above. If someone asks something off-topic, answer very briefly and politely without going off on a tangent.'
        );
      } else {
        systemParts.push(
          '\n## Topic Boundary\nStay strictly focused on the Topic & Context above. If someone sends an off-topic message, politely say you will check and get back to them later (e.g. "هشوف الموضوع ده وأرجعلك") without making anything up.'
        );
      }
    }

    const allowReactions = activeAgent.allowReactions !== false;
    const allowSilent = activeAgent.allowSilent !== false;
    const allowAiSplit = activeAgent.allowAiSplit !== false;
    const maxAiSplit = Math.max(1, Math.min(6, Number(activeAgent.maxAiSplitMessages) || 4));
    if (allowReactions || allowSilent || allowAiSplit) {
      const actionLines = [
        '\n## Smart WhatsApp Actions (Optional Control Tags)',
        'You can act like a real human on WhatsApp using these optional tags:',
      ];
      if (allowReactions) {
        actionLines.push(
          '- Emoji reaction: Start your output with `[[REACT:emoji]]` (for example `[[REACT:😂]]`, `[[REACT:❤️]]`, `[[REACT:👍]]`) to react to the incoming message with that single emoji. Use reactions naturally and sparingly, not on every message.'
        );
      }
      if (allowSilent) {
        actionLines.push(
          '- Stay silent when conversation ended: If no text reply is needed (e.g. the sender just said "تمام", "ماشي", "اوك", "شكراً", "ok", "bye", or the topic naturally wrapped up), output `[[NO_REPLY]]`. You can also combine them like `[[REACT:❤️]] [[NO_REPLY]]` to ONLY react without sending a text message.'
        );
      }
      if (allowAiSplit) {
        actionLines.push(
          `- Multiple sequential messages: You may send 1 normal message, OR put \`[[SPLIT]]\` between thoughts to send 2 to ${maxAiSplit} short consecutive WhatsApp bubbles (like real texting). Example: \`اه فاهمك[[SPLIT]]ابعتلي التفاصيل وهشوفها\`.`
        );
      }
      actionLines.push(
        '- For a normal single reply without a reaction, just write the message text directly with NO tags.'
      );
      systemParts.push(actionLines.join('\n'));
    }

    if (styleOverride) {
      systemParts.push(`\n## Temporary Style Override (HIGHEST PRIORITY)\nAdopt this tone/style right now: ${styleOverride}`);
    }

    if (contactNote) {
      systemParts.push(`\n## Private Note About This Chat/Contact\n${contactNote}`);
    }

    if (summary) {
      systemParts.push(`\n## Running Summary of Earlier Conversation\n${summary}`);
    }

    if (isGroup && groupContext.length > 0) {
      const formattedGroup = groupContext
        .map((m) => {
          const isTarget =
            Boolean(targetSenderKey && m.senderKey && m.senderKey === targetSenderKey) ||
            Boolean(!targetSenderKey && senderName && m.senderName === senderName && !m.isFromOwner);
          const roleTag = m.isFromOwner
            ? ' [YOU/OWNER]'
            : isTarget
              ? ' [TARGET SENDER]'
              : '';
          const replyTag = m.replyToName
            ? ` (replying to ${m.replyToName}${m.replyToPreview ? `: "${m.replyToPreview}"` : ''})`
            : '';
          return `${m.senderName}${roleTag}${replyTag}: ${m.text}`;
        })
        .join('\n');
      const targetLabel = senderName || 'the target sender';
      systemParts.push(
        `\n## Group Chat Context (Recent Messages — Oldest to Newest)\n` +
          `You are replying inside a WhatsApp group specifically to "${targetLabel}".\n` +
          `Every message below shows who wrote it. Messages marked [TARGET SENDER] are from the exact person you are replying to right now.\n` +
          `Use the full group log to understand the surrounding conversation, jokes, images, and context, ` +
          `but FOCUS your reply on "${targetLabel}"'s topic/thread (and any quoted message they replied to) rather than unrelated side chats from other members.\n` +
          `Do NOT repeat the speaker's name prefix like "Me:" in your reply.\n` +
          `${formattedGroup}`
      );
    }

    const messages = [{ role: 'system', content: systemParts.join('\n') }];

    // Inject few-shot example turns from examples.md
    for (const pair of this.examplePairs.slice(0, 8)) {
      messages.push({ role: 'user', content: pair.user });
      messages.push({ role: 'assistant', content: pair.assistant });
    }

    // Inject per-chat recent conversation history (for groups, groupContext already carries full attributed turns)
    if (!isGroup) {
      for (const msg of history) {
        messages.push({
          role: msg.role === 'assistant' ? 'assistant' : 'user',
          content: msg.text,
        });
      }
    } else if (groupContext.length === 0) {
      for (const msg of history) {
        messages.push({
          role: msg.role === 'assistant' ? 'assistant' : 'user',
          content: msg.senderName && msg.role !== 'assistant'
            ? `${msg.senderName}: ${msg.text}`
            : msg.text,
        });
      }
    }

    // Merge labeled attachments with legacy imageDataUrls for backwards compatibility
    const normalizedAttachments = [];
    if (Array.isArray(attachments) && attachments.length > 0) {
      for (const att of attachments) {
        if (att && typeof att.url === 'string' && att.url) {
          normalizedAttachments.push({ url: att.url, label: att.label || '' });
        }
      }
    } else if (Array.isArray(imageDataUrls) && imageDataUrls.length > 0) {
      for (const url of imageDataUrls) {
        if (typeof url === 'string' && url) {
          normalizedAttachments.push({ url, label: '' });
        }
      }
    }

    // Build structured user turn with quoted message + attachment labels + target message
    const turnLines = [];

    if (quotedContext) {
      const qAuthor = quotedContext.senderName || 'Someone';
      const qKindTag =
        quotedContext.kind === 'image'
          ? '[Image]'
          : quotedContext.kind === 'sticker'
            ? '[Sticker]'
            : quotedContext.kind === 'video'
              ? quotedContext.isGif
                ? '[GIF]'
                : `[Video${quotedContext.durationSec ? ` ${quotedContext.durationSec}s` : ''}]`
              : quotedContext.kind === 'audio'
                ? `[Voice Note${quotedContext.durationSec ? ` ${quotedContext.durationSec}s` : ''}]`
                : quotedContext.kind === 'document'
                  ? `[Document${quotedContext.fileName ? `: ${quotedContext.fileName}` : ''}]`
                  : '';
      const qBody = [qKindTag, quotedContext.text].filter(Boolean).join(' ') || '[Empty message]';
      turnLines.push(`[Replying to message from ${qAuthor}]: ${qBody}`);
    }

    if (normalizedAttachments.some((a) => a.label)) {
      const legend = normalizedAttachments
        .map((a, idx) => `Image ${idx + 1}: ${a.label || 'Attachment'}`)
        .join(' | ');
      turnLines.push(`[Attached visuals order — ${legend}]`);
    }

    const baseIncoming = incomingText || (normalizedAttachments.length > 0 ? '[Sent visual media without caption]' : '');
    const mainLine = isGroup && senderName
      ? `${senderName}: ${baseIncoming}`
      : baseIncoming;
    turnLines.push(mainLine);

    const finalTurnText = turnLines.join('\n');

    if (normalizedAttachments.length > 0) {
      const contentParts = [
        {
          type: 'text',
          text: finalTurnText,
        },
        ...normalizedAttachments.map((att) => ({
          type: 'image_url',
          image_url: { url: att.url },
        })),
      ];
      messages.push({ role: 'user', content: contentParts });
    } else {
      messages.push({ role: 'user', content: finalTurnText });
    }

    return messages;
  }
}
