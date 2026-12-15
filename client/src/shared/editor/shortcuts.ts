const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export function shortcut(key: string): string {
  return mac ? key.replace("Ctrl+", "⌘").replace("Alt+", "⌥").replace("Shift+", "⇧") : key;
}

/** On touch screens Shift+Enter inserts a line, just like Enter. */
export function shiftEnterEndsEdit(): boolean {
  return typeof matchMedia !== "function" || !matchMedia("(pointer: coarse)").matches;
}

export function doneShortcut(): string | undefined {
  if (!shiftEnterEndsEdit()) {
    return undefined;
  }
  return mac ? "Shift+Return" : "Shift+Enter";
}
