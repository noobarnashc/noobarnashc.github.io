// NBHC two-way support worker; deployed from GitHub main branch.
export default {
  async fetch(request, env) {
    const allowedOrigin = "https://noobarnashc.github.io";
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin"
    };
    const json = (data, status = 200) => new Response(JSON.stringify(data), {
      status,
      headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
    });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (origin && origin !== allowedOrigin) return json({ error: "Origin not allowed" }, 403);

    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return json({ ok: true });
    if (!env.NBHC_CHAT) return json({ error: "Chat storage is not configured." }, 500);

    if (request.method === "POST" && url.pathname === "/api/support") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Ogiltig förfrågan." }, 400); }

      const message = typeof body.message === "string" ? body.message.trim() : "";
      const isApplication = body.type === "application";
      const applicationName = typeof body.title === "string" ? body.title.trim().slice(0, 40) : "";
      let conversationId = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
      if (!message || message.length > 1500) {
        return json({ error: "Meddelandet måste innehålla 1–1500 tecken." }, 400);
      }
      if (!/^[a-zA-Z0-9_-]{8,80}$/.test(conversationId)) conversationId = crypto.randomUUID();
      if (!env.DISCORD_WEBHOOK_URL) return json({ error: "Supporten är inte konfigurerad." }, 500);

      const now = new Date().toISOString();
      const conversationKey = "conv:" + conversationId;
      let conversation = await env.NBHC_CHAT.get(conversationKey, "json");
      const isNewConversation = !conversation;
      if (!conversation) {
        const sequenceKey = isApplication ? "sequence:applications" : "sequence:leadership";
        const previousSequence = Number(await env.NBHC_CHAT.get(sequenceKey) || 0);
        const sequence = previousSequence + 1;
        await env.NBHC_CHAT.put(sequenceKey, String(sequence));
        conversation = {
          id: conversationId,
          createdAt: now,
          threadId: null,
          lastMessageId: null,
          type: isApplication ? "application" : "leadership",
          sequence
        };
      }

      if (conversation.closed) return json({ error: "Konversationen är stängd. Starta en ny chatt." }, 409);
      if (conversation.threadId) {
        const followup = await fetch("https://discord.com/api/v10/channels/" + conversation.threadId + "/messages", {
          method: "POST",
          headers: { "Authorization": "Bot " + env.DISCORD_BOT_TOKEN, "Content-Type": "application/json" },
          body: JSON.stringify({ content: message, allowed_mentions: { parse: [] } })
        });
        if (!followup.ok) return json({ error: "Kunde inte skicka i supporttråden (Discord " + followup.status + ")." }, 502);
        await followup.json();
        conversation.updatedAt = now;
        await env.NBHC_CHAT.put(conversationKey, JSON.stringify(conversation), { expirationTtl: 60 * 60 * 24 * 30 });
        return json({ ok: true, conversationId, repliesReady: true });
      }

      let discordResponse;
      try {
        discordResponse = await fetch(env.DISCORD_WEBHOOK_URL + "?wait=true", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content: (conversation.type === "application" ? "📝 **ANSÖKNING #" + conversation.sequence + "**" : "🗯️ **CHATT MED LEDNING #" + conversation.sequence + "**") + "\n" + message,
            username: "NBHC Hemsida",
            allowed_mentions: { parse: [] }
          })
        });
      } catch {
        return json({ error: "Kunde inte nå Discord just nu." }, 502);
      }
      if (!discordResponse.ok) return json({ error: "Discord kunde inte ta emot meddelandet." }, 502);

      const discordMessage = await discordResponse.json().catch(() => ({}));

      // When the existing NBHC bot token is added as a Worker secret,
      // make a private conversation thread under the support-channel post.
      if (env.DISCORD_BOT_TOKEN && discordMessage.id && !conversation.threadId) {
        try {
          const threadResponse = await fetch(
            "https://discord.com/api/v10/channels/1580384865117798451/messages/" + discordMessage.id + "/threads",
            {
              method: "POST",
              headers: {
                "Authorization": "Bot " + env.DISCORD_BOT_TOKEN,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                name: (conversation.type === "application" ? "Ansökning #" : "Chatta med ledning #") + conversation.sequence,
                auto_archive_duration: 1440
              })
            }
          );
          if (threadResponse.ok) {
            const thread = await threadResponse.json();
            conversation.threadId = thread.id;
            conversation.lastMessageId = thread.id;
            conversation.threadError = null;
          } else {
            const errorText = await threadResponse.text();
            conversation.threadError = {
              status: threadResponse.status,
              detail: errorText.slice(0, 500)
            };
          }
        } catch (error) {
          conversation.threadError = {
            status: 0,
            detail: String(error).slice(0, 300)
          };
        }
      }

      conversation.updatedAt = now;
      await env.NBHC_CHAT.put(conversationKey, JSON.stringify(conversation), {
        expirationTtl: 60 * 60 * 24 * 30
      });
      return json({
        ok: true,
        conversationId,
        repliesReady: !!conversation.threadId,
        threadError: conversation.threadError || null
      });
    }

    if (request.method === "POST" && url.pathname === "/api/support/close") {
      let body;
      try { body = await request.json(); } catch { return json({ error: "Ogiltig förfrågan." }, 400); }
      const id = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
      if (!/^[a-zA-Z0-9_-]{8,80}$/.test(id)) return json({ error: "Ogiltigt chatt-ID." }, 400);
      const key = "conv:" + id;
      const conversation = await env.NBHC_CHAT.get(key, "json");
      if (!conversation) return json({ error: "Chatten hittades inte." }, 404);
      if (!conversation.closed) {
        conversation.closed = true;
        conversation.closedBy = "visitor";
        conversation.closedAt = new Date().toISOString();

        // Post a visible closure notice in the matching Discord thread.
        if (conversation.threadId && env.DISCORD_BOT_TOKEN) {
          const notice = await fetch("https://discord.com/api/v10/channels/" + conversation.threadId + "/messages", {
            method: "POST",
            headers: {
              "Authorization": "Bot " + env.DISCORD_BOT_TOKEN,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              content: "Denna chatt är nu stäng 🔒",
              allowed_mentions: { parse: [] }
            })
          });
          if (!notice.ok) {
            conversation.closeNoticeError = "Discord " + notice.status;
          }
        }
        await env.NBHC_CHAT.put(key, JSON.stringify(conversation), { expirationTtl: 60 * 60 * 24 * 30 });
      }
      return json({ ok: true, closed: true, closeNoticeSent: !conversation.closeNoticeError });
    }

    if (request.method === "GET" && url.pathname === "/api/support/replies") {
      const conversationId = (url.searchParams.get("conversationId") || "").trim();
      if (!/^[a-zA-Z0-9_-]{8,80}$/.test(conversationId)) {
        return json({ error: "Ogiltigt chatt-ID." }, 400);
      }
      const conversation = await env.NBHC_CHAT.get("conv:" + conversationId, "json");
      if (!conversation) return json({ error: "Chatten hittades inte." }, 404);
      const replies = await env.NBHC_CHAT.get("replies:" + conversationId, "json") || [];
      return json({ ok: true, replies, repliesReady: !!conversation.threadId, closed: !!conversation.closed, closedBy: conversation.closedBy || null });
    }

    return json({ error: "Not found" }, 404);
  },

  async scheduled(event, env, ctx) {
    if (!env.DISCORD_BOT_TOKEN || !env.NBHC_CHAT) return;

    const listed = await env.NBHC_CHAT.list({ prefix: "conv:", limit: 1000 });
    for (const key of listed.keys) {
      const conversation = await env.NBHC_CHAT.get(key.name, "json");
      if (!conversation || !conversation.threadId) continue;

      const params = new URLSearchParams({ limit: "100" });
      if (conversation.lastMessageId) params.set("after", conversation.lastMessageId);

      const response = await fetch(
        "https://discord.com/api/v10/channels/" + conversation.threadId + "/messages?" + params.toString(),
        { headers: { "Authorization": "Bot " + env.DISCORD_BOT_TOKEN } }
      );
      if (!response.ok) continue;

      const messages = await response.json();
      if (!Array.isArray(messages) || messages.length === 0) continue;
      messages.sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : (BigInt(a.id) > BigInt(b.id) ? 1 : 0));

      let replies = await env.NBHC_CHAT.get("replies:" + conversation.id, "json") || [];
      for (const item of messages) {
        if (item.author && !item.author.bot && typeof item.content === "string" && item.content.trim()) {
          if (item.content.trim().toLowerCase() === "!stäng") {
            conversation.closed = true;
            conversation.closedBy = "leadership";
            conversation.closedAt = item.timestamp;
            await fetch("https://discord.com/api/v10/channels/" + conversation.threadId + "/messages", {
              method: "POST",
              headers: { "Authorization": "Bot " + env.DISCORD_BOT_TOKEN, "Content-Type": "application/json" },
              body: JSON.stringify({ content: "🔒 Konversationen har stängts av ledningen." })
            });
          } else replies.push({
            id: item.id,
            author: item.author.global_name || item.author.username || "NBHC Ledning",
            content: item.content.slice(0, 2000),
            createdAt: item.timestamp
          });
        }
        conversation.lastMessageId = item.id;
      }

      replies = replies.slice(-100);
      await env.NBHC_CHAT.put("replies:" + conversation.id, JSON.stringify(replies), {
        expirationTtl: 60 * 60 * 24 * 30
      });
      await env.NBHC_CHAT.put(key.name, JSON.stringify(conversation), {
        expirationTtl: 60 * 60 * 24 * 30
      });
    }
  }
};
