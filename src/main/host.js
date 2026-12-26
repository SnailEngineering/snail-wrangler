const { clipboard, dialog, nativeTheme, shell } = require('electron')
const { backgroundFor } = require('../shared/theme.mjs')

// What an operation asks of the desktop around it: a dialog, the window's
// colour, the clipboard. This is the Electron one; without a window there is another, or none.
// `currentWindow` answers the window that is open right now, or null.
function createHost(currentWindow) {
  // A dialog with no live window to belong to is still a dialog.
  const showDialog = (kind, options) => {
    const win = currentWindow()
    return win ? dialog[kind](win, options) : dialog[kind](options)
  }

  return {
    // The folder chosen, or null.
    async openFolder() {
      const result = await showDialog('showOpenDialog', { properties: ['openDirectory'] })
      return result.canceled ? null : result.filePaths[0]
    },
    // The path to save to, or null. Writing it is the caller's.
    async saveFile(options) {
      const result = await showDialog('showSaveDialog', options)
      return result.canceled || !result.filePath ? null : result.filePath
    },
    showFile: file => shell.showItemInFolder(file),
    copyText: text => clipboard.writeText(text),
    paintBackground(theme) {
      currentWindow()?.setBackgroundColor(backgroundFor(theme, nativeTheme.shouldUseDarkColors))
    },
  }
}

module.exports = { createHost }
