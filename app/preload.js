const { contextBridge, ipcRenderer: ipc } = require("electron");
contextBridge.exposeInMainWorld("sky", {
  on: (name, fn) => {
    if (["ui", "mark", "clear"].includes(name))
      ipc.on(name, (_, ...args) => fn(...args));
  },
  send: (name, ...args) => {
    if (
      [
        "resize",
        "stop",
        "hide",
        "result",
        "audio",
        "spoken",
        "command",
        "warm",
      ].includes(name)
    )
      ipc.send(name, ...args);
  },
  invoke: (name, ...args) => {
    if (
      [
        "voice",
        "save",
        "settings",
        "checkUpdates",
        "automaticUpdates",
        "pointerMode",
        "account",
        "routerModels",
        "gatewayModels",
        "localModels",
        "localGuide",
        "permissions",
        "testScreen",
        "getKey",
        "aiosStatus",
      ].includes(name)
    )
      return ipc.invoke(name, ...args);
  },
});
