async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Access-Pin",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (env.ACCESS_PIN) {
      const providedPin = request.headers.get("X-Access-Pin") || "";
      if (providedPin !== env.ACCESS_PIN) {
        return new Response(JSON.stringify({ error: "Invalid or missing Access PIN" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    if (!env.AI) {
      return new Response(JSON.stringify({ error: "Workers AI binding (AI) is not configured" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    try {
      const { model = "fast", prompt } = await request.json();
      if (!prompt) {
        return new Response(JSON.stringify({ error: "Missing prompt" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // 1. Check Cloudflare Edge Cache (7-day TTL -> 0 AI Neurons for repeat prompts)
      const url = new URL(request.url);
      const cacheHash = await sha256Hex(`${model}::${prompt}`);
      const cacheKey = new Request(`${url.origin}/__ai_cache/${cacheHash}`, { method: "GET" });
      const edgeCache = caches.default;
      const cached = await edgeCache.match(cacheKey);
      if (cached) {
        const body = await cached.text();
        return new Response(body, {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json", "X-Cache": "HIT" },
        });
      }

      const primaryModel = model === "fast"
        ? "@cf/meta/llama-3.1-8b-instruct-fast"
        : "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
      const fallbackModel = "@cf/meta/llama-3.1-8b-instruct-fast";

      const messages = [
        {
          role: "system",
          content: "You are an expert analyst. Produce concise, specific, well-structured Markdown summaries of WhatsApp chats. Preserve exact project names, people's names, dates, numbers, and decisions. Translate any Roman Urdu/Hindi into clear English.",
        },
        { role: "user", content: prompt },
      ];

      let aiRes;
      let usedModel = primaryModel;
      try {
        aiRes = await env.AI.run(primaryModel, { messages, max_tokens: 2048 });
      } catch (primaryErr) {
        // Automatic failover to lightweight 8B-fast if 70B quota/capacity is reached
        if (primaryModel !== fallbackModel) {
          usedModel = fallbackModel;
          aiRes = await env.AI.run(fallbackModel, { messages, max_tokens: 2048 });
        } else {
          throw primaryErr;
        }
      }

      const text = aiRes?.response || "";
      const payload = JSON.stringify({
        modelUsed: usedModel,
        candidates: [{ content: { parts: [{ text }] } }],
      });

      if (text) {
        await edgeCache.put(
          cacheKey,
          new Response(payload, {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "public, max-age=604800",
            },
          })
        );
      }

      return new Response(payload, {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json", "X-Cache": "MISS" },
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: err.message || "AI inference error" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  },
};
