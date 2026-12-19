const { languageCode } = require("./languages");
const { localModel, studioId } = require("./local-services");
const { tokenFile } = require("./aios-token");
const names = {
  api: "OpenAI",
  vercel: "Vercel AI Gateway",
  openrouter: "OpenRouter",
  routerlive: "OpenRouter",
  gemini: "Google Gemini",
  aios: "AIOS",
};
const slots = {
  api: "secret",
  vercel: "gatewaySecret",
  openrouter: "routerSecret",
  routerlive: "routerSecret",
  gemini: "geminiSecret",
  aios: "aiosSecret",
};
const variables = {
  api: "OPENAI_API_KEY",
  vercel: "AI_GATEWAY_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  routerlive: "OPENROUTER_API_KEY",
  gemini: "GEMINI_API_KEY",
  aios: "AIOS_TOKEN",
};
const liveModels = {
  gemini: ["gemini-4-live", "gemini-3.8-live"],
  routerlive: ["google/gemini-3.8-live"],
};
const defaults = {
  api: "gpt-realtime-2.1",
  vercel: "google/gemini-4-neon-fast",
  openrouter: "google/gemini-4-neon",
  gemini: liveModels.gemini[0],
  routerlive: liveModels.routerlive[0],
  ollama: "qwen3-vl:2b-instruct",
  studio: "",
  minicpm: "MiniCPM-o 4.5",
  chatgpt: "",
  aios: "kernel",
};

// Keep an explicit choice, including a subscription or local model, across launches.
function availableKey(config, env = process.env) {
  return ["gemini", "api", "openrouter", "vercel"].find(
    (id) => env[variables[id]] || config[slots[id]],
  );
}
function modelSettings(config, env = process.env) {
  return {
    ...defaults,
    ollama: config.model || defaults.ollama,
    api: env.OPENSKY_MODEL || defaults.api,
    ...config.models,
  };
}
function credentials(config, env = process.env) {
  return Object.fromEntries(
    Object.keys(slots).map((id) => [
      id,
      {
        saved: Boolean(config[slots[id]]),
        env: env[variables[id]]
          ? variables[id]
          : id === "aios" && !config[slots[id]] && tokenFile()
            ? tokenFile().label
            : null,
      },
    ]),
  );
}
function readKey(id, config, storage, env = process.env) {
  if (!Object.hasOwn(slots, id)) return null;
  const value = config[slots[id]];
  return (
    env[variables[id]] ||
    (value ? storage.decryptString(Buffer.from(value, "base64")) : "") ||
    (id === "aios" ? tokenFile()?.read() || "" : "")
  );
}
function saveConfig(config, prefs, storage, env = process.env) {
  const { provider: id, model, key, remove } = prefs;
  if (!Object.hasOwn(defaults, id)) throw Error("Unknown connection.");
  if (
    id === "studio"
      ? !studioId(model)
      : id === "minicpm"
        ? model !== defaults.minicpm
        : typeof model !== "string" || !/^[~a-zA-Z0-9._:/-]{1,160}$/.test(model)
  )
    throw Error("Choose a model first.");
  if (id === "ollama" && !localModel(model))
    throw Error("Use a locally installed model.");
  if (liveModels[id] && !liveModels[id].includes(model))
    throw Error("Select a supported Gemini Live model.");
  const next = {
    ...config,
    provider: id,
    models: { ...config.models, [id]: model },
    slow: !!prefs.slow,
    speed:
      id === "chatgpt"
        ? ["priority", "ultrafast"].includes(prefs.speed)
          ? prefs.speed
          : ""
        : config.speed,
    language: languageCode(prefs.language ?? config.language),
    preferences: prefs.preferences.slice(0, 3000),
    onboarded: true,
    autoListen: !!prefs.autoListen,
    // Absent (an older page, another connection): as it was.
    aiosWindows: !!(prefs.aiosWindows ?? config.aiosWindows),
  };
  if (slots[id]) {
    const slot = slots[id];
    if (remove) delete next[slot];
    if (key) {
      if (env[variables[id]]) throw Error("The environment key is active.");
      if (id !== "vercel" && /^vck[_-]/.test(key))
        throw Error("Choose Vercel AI Gateway for this key.");
      if (id === "vercel" && /^(sk-|AIza|AQ\.|vcp_)/.test(key))
        throw Error("Use a Vercel AI Gateway API key.");
      if (id === "api" && key.startsWith("sk-or-"))
        throw Error("Choose OpenRouter for this key.");
      if (slot === "routerSecret" && !key.startsWith("sk-or-"))
        throw Error("Use an OpenRouter key beginning with sk-or-.");
      if (id === "gemini" && key.startsWith("sk-"))
        throw Error("Use a Gemini API key from Google AI Studio.");
      if (id === "api" && /^(AIza|AQ\.)/.test(key))
        throw Error("Choose Gemini Live · Google for this key.");
      if (
        !storage.isEncryptionAvailable() ||
        (typeof storage.getSelectedStorageBackend === "function" &&
          storage.getSelectedStorageBackend() === "basic_text")
      )
        throw Error(
          "Unlock the system key store or set " + variables[id] + ".",
        );
      next[slot] = storage.encryptString(key).toString("base64");
    }
    if (
      !env[variables[id]] &&
      !next[slot] &&
      !remove &&
      !(id === "aios" && tokenFile())
    )
      throw Error("Enter your " + names[id] + " API key.");
    if (remove && !key) next.autoListen = false;
  }
  return next;
}
function codexModels(data) {
  return data
    .filter((m) => m.inputModalities?.includes("image") && !m.hidden)
    .map((m) => ({
      id: m.model,
      audio: m.inputModalities.includes("audio"),
      preferred: !!m.isDefault,
      tiers: (m.serviceTiers || [])
        .filter((t) => ["priority", "ultrafast"].includes(t.id))
        .map((t) => ({ id: t.id, name: t.name })),
    }))
    .sort(
      (a, b) =>
        Number(b.audio) - Number(a.audio) ||
        Number(b.preferred) - Number(a.preferred),
    );
}
function routerModels(data) {
  return data
    .filter(
      (m) =>
        m.architecture?.input_modalities?.includes("image") &&
        m.supported_parameters?.includes("tools") &&
        !m.id.endsWith(":batch"),
    )
    .map((m) => ({
      id: m.id,
      audio: m.architecture.input_modalities.includes("audio"),
    }))
    .sort(
      (a, b) => Number(b.audio) - Number(a.audio) || a.id.localeCompare(b.id),
    );
}
module.exports = {
  availableKey,
  modelSettings,
  credentials,
  readKey,
  saveConfig,
  codexModels,
  routerModels,
  liveModels,
  defaults,
};
