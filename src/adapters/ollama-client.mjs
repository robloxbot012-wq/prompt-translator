import http from "node:http";
import https from "node:https";
import net from "node:net";
import {
  DEFAULT_OLLAMA_CONNECT_MS,
  DEFAULT_OLLAMA_STALL_MS,
  DEFAULT_OLLAMA_TIMEOUT_MS,
} from "../core/types.mjs";
import { httpJson } from "./lockout.mjs";

export function checkTcpPort(host, port, timeoutMs = 250) {
  return new Promise((resolvePromise) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        sock.destroy();
        resolvePromise(ok);
      }
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
    try {
      sock.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

/**
 * Resolve fastest reachable Ollama endpoint:
 * 1. Explicit directOllamaUrl override (if configured via PROMPT_TRANSLATOR_OLLAMA_URL)
 * 2. 127.0.0.1:11434 (150ms TCP)
 * 3. Remaining LAN hosts in parallel (280ms TCP, picking highest priority)
 * 4. Remote HTTPS gateway (/api/tags 1200ms)
 * @param {ReturnType<import("./config.mjs").loadRuntimeConfig>} config
 */
export async function resolveOllamaEndpoint(config) {
  if (config.directOllamaUrl) {
    const parsed = new URL(config.directOllamaUrl);
    const headers = config.remote?.token
      ? { Authorization: `Bearer ${config.remote.token}` }
      : {};
    return {
      mode: parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" ? "local" : "remote",
      host: parsed.hostname,
      baseUrl: config.directOllamaUrl,
      headers,
    };
  }

  if (process.env.LOCAL_AIDE_FORCE_REMOTE !== "1" && config.hosts.length > 0) {
    const hosts = [...config.hosts];
    if (hosts[0] === "127.0.0.1") {
      if (await checkTcpPort("127.0.0.1", config.ollamaPort, 150)) {
        return {
          mode: "local",
          host: "127.0.0.1",
          baseUrl: `http://127.0.0.1:${config.ollamaPort}`,
          headers: {},
        };
      }
      hosts.shift();
    }

    if (hosts.length > 0) {
      const checks = await Promise.all(
        hosts.map(async (host, idx) => ({
          host,
          idx,
          ok: await checkTcpPort(host, config.ollamaPort, host === "127.0.0.1" ? 150 : 280),
        }))
      );
      const hit = checks.find((c) => c.ok);
      if (hit) {
        return {
          mode: hit.host === "127.0.0.1" ? "local" : "lan",
          host: hit.host,
          baseUrl: `http://${hit.host}:${config.ollamaPort}`,
          headers: {},
        };
      }
    }
  }

  if (config.remote) {
    const headers = config.remote.token ? { Authorization: `Bearer ${config.remote.token}` } : {};
    const probe = await httpJson(`${config.remote.url}/api/tags`, { headers, timeoutMs: 1200 });
    if (probe.ok) {
      return {
        mode: "remote",
        host: new URL(config.remote.url).hostname,
        baseUrl: config.remote.url,
        headers,
      };
    }
  }

  return null;
}

function streamChatOnce(urlStr, headers, bodyObj, { connectMs, stallMs, hardTimeoutMs }) {
  return new Promise((resolvePromise) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      return resolvePromise({ ok: false, status: 0, code: "endpoint_unreachable", reason: "Invalid Ollama URL" });
    }

    const mod = parsed.protocol === "https:" ? https : http;
    const payload = Buffer.from(JSON.stringify(bodyObj), "utf8");
    let done = false;
    let connectTimer = null;
    let stallTimer = null;
    let hardTimer = null;
    let req = null;

    const cleanup = () => {
      if (connectTimer) clearTimeout(connectTimer);
      if (stallTimer) clearTimeout(stallTimer);
      if (hardTimer) clearTimeout(hardTimer);
    };

    const finish = (result) => {
      if (!done) {
        done = true;
        cleanup();
        resolvePromise(result);
      }
    };

    const resetStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        if (req) req.destroy();
        finish({ ok: false, status: 0, code: "timeout", reason: `Ollama stream stalled for ${stallMs}ms` });
      }, stallMs);
    };

    hardTimer = setTimeout(() => {
      if (req) req.destroy();
      finish({ ok: false, status: 0, code: "timeout", reason: `Ollama request exceeded ${hardTimeoutMs}ms deadline` });
    }, hardTimeoutMs);

    const clearConnect = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };

    connectTimer = setTimeout(() => {
      if (req) req.destroy();
      finish({ ok: false, status: 0, code: "timeout", reason: `Ollama connection timed out after ${connectMs}ms` });
    }, connectMs);

    req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: {
          ...headers,
          Accept: "application/x-ndjson, application/json",
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": payload.length,
        },
      },
      (res) => {
        clearConnect();
        resetStall();

        const status = res.statusCode || 0;
        let lineBuffer = "";
        let rawBody = "";
        let contentAcc = "";
        let doneReason = null;

        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          resetStall();
          if (status < 200 || status >= 300) {
            rawBody += chunk;
            return;
          }
          lineBuffer += chunk;
          const lines = lineBuffer.split(/\r?\n/);
          lineBuffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const obj = JSON.parse(trimmed);
              if (obj?.done_reason) doneReason = obj.done_reason;
              if (obj?.message?.content) {
                contentAcc += obj.message.content;
              } else if (typeof obj?.response === "string") {
                contentAcc += obj.response;
              }
            } catch {}
          }
        });

        res.on("end", () => {
          if (status < 200 || status >= 300) {
            if (status === 503 && rawBody.toLowerCase().includes("local-aide disabled:")) {
              const reason = rawBody.trim();
              const isQuiet = reason.toLowerCase().includes("quiet hours");
              return finish({
                ok: false,
                status,
                code: isQuiet ? "locked_out_quiet_hours" : "locked_out_lora_training",
                reason,
              });
            }
            return finish({
              ok: false,
              status,
              code: "http_error",
              reason: `Ollama HTTP ${status}: ${rawBody.slice(0, 200).trim()}`,
              rawBody,
            });
          }

          if (lineBuffer.trim()) {
            try {
              const obj = JSON.parse(lineBuffer.trim());
              if (obj?.done_reason) doneReason = obj.done_reason;
              if (obj?.message?.content) contentAcc += obj.message.content;
              else if (typeof obj?.response === "string") contentAcc += obj.response;
            } catch {
              if (!contentAcc) contentAcc = lineBuffer;
            }
          }

          if (status === 200 && !contentAcc.trim()) {
            return finish({
              ok: false,
              status,
              code: "invalid_output",
              reason: `Ollama returned empty content (done_reason=${doneReason || "unknown"})`,
            });
          }

          finish({ ok: true, status, content: contentAcc, doneReason: doneReason || null });
        });
      }
    );

    req.on("socket", (sock) => {
      if (!sock.connecting) {
        clearConnect();
      } else {
        sock.once("connect", clearConnect);
      }
    });

    req.on("error", (err) => {
      finish({
        ok: false,
        status: 0,
        code: "endpoint_unreachable",
        reason: err?.message || "Ollama connection failed",
      });
    });

    req.write(payload);
    req.end();
  });
}

/**
 * Call local/LAN/remote Ollama /api/chat with streaming stall detection,
 * HTTP 400 schema retry ("format": "json"), and HTTP 503 gateway lockout mapping.
 * @param {ReturnType<import("./config.mjs").loadRuntimeConfig>} config
 * @param {object} requestBody
 */
export async function callOllamaChat(config, requestBody) {
  const endpoint = await resolveOllamaEndpoint(config);
  if (!endpoint) {
    return {
      ok: false,
      code: "endpoint_unreachable",
      reason: "No local, LAN, or remote Ollama endpoint reachable",
    };
  }

  const startMs = Date.now();
  const hardTimeoutMs = config.ollamaTimeoutMs || DEFAULT_OLLAMA_TIMEOUT_MS;
  const connectMs = Math.min(DEFAULT_OLLAMA_CONNECT_MS, hardTimeoutMs);
  const stallMs = Math.min(DEFAULT_OLLAMA_STALL_MS, hardTimeoutMs);
  const chatUrl = `${endpoint.baseUrl}/api/chat`;

  let res = await streamChatOnce(chatUrl, endpoint.headers, requestBody, {
    connectMs,
    stallMs,
    hardTimeoutMs,
  });

  if (
    !res.ok &&
    res.status === 400 &&
    typeof res.rawBody === "string" &&
    /format|schema/i.test(res.rawBody) &&
    requestBody.format &&
    typeof requestBody.format === "object"
  ) {
    const remainingMs = hardTimeoutMs - (Date.now() - startMs);
    if (remainingMs > 400) {
      res = await streamChatOnce(
        chatUrl,
        endpoint.headers,
        { ...requestBody, format: "json" },
        {
          connectMs: Math.min(connectMs, remainingMs),
          stallMs: Math.min(stallMs, remainingMs),
          hardTimeoutMs: remainingMs,
        }
      );
    }
  }

  if (!res.ok) {
    return { ok: false, code: res.code, reason: res.reason };
  }

  return {
    ok: true,
    content: res.content,
    doneReason: res.doneReason || null,
    model: requestBody.model,
    endpointMode: endpoint.mode,
    elapsedMs: Math.max(1, Date.now() - startMs),
  };
}
