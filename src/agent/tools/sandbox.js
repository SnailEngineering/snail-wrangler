const { clean } = require('../shape')

// What a sandbox has besides: a library to look at.

const accepts = (setting, value) => {
  if (setting.type === 'checkbox') return typeof value === 'boolean'
  if (setting.options) return setting.options.some(option => option.value === value)
  return typeof value === 'string' && value.length <= 200
}

function schemaFor({ type, options, help }) {
  if (type === 'checkbox') return { type: 'boolean', description: help }
  return options
    ? { type: 'string', enum: options.map(option => option.value), description: help }
    : { type: 'string', maxLength: 200, description: help }
}

function sandboxTools(operations, sandboxMoves) {
  const types = operations.getMediaTypes().filter(type => type.status === 'ready')
  // A credential is not one of them. It would be in the agent's own transcript
  // from then on, and comes from the environment instead.
  const settingsOf = type => type.settings.filter(setting => !setting.credential)

  // Only what the type declares: `addLibrary` stores what it is given, and an
  // option nothing knows to be a credential would be stored as it was typed.
  function checked(type, options = {}) {
    const declared = new Map(settingsOf(type).map(setting => [setting.id, setting]))
    for (const [id, value] of Object.entries(options)) {
      if (!declared.has(id)) throw new Error(`${type.label} libraries have no such option. They have: ${[...declared.keys()].join(', ') || 'none'}.`)
      if (!accepts(declared.get(id), value)) throw new Error(`That is not a value ${id} can have.`)
    }
    return options
  }

  const createLibrary = {
    name: 'create_library',
    title: 'Create a library',
    description: 'Add a folder in the sandbox as a library. The folder must be there already: list_libraries says where to put it. A folder that is a library of that type already is given back as it is, with created false.',
    inputSchema: {
      type: 'object',
      properties: {
        media_type: { type: 'string', enum: types.map(type => type.id) },
        folder: { type: 'string', minLength: 1, maxLength: 1000, description: 'Relative to libraries_folder, or a full path inside it.' },
        name: { type: 'string', maxLength: 100 },
        options: {
          type: 'object',
          properties: Object.fromEntries(types.flatMap(settingsOf).map(setting => [setting.id, schemaFor(setting)])),
          additionalProperties: false,
          description: `What each type takes: ${types.map(type => `${type.id}: ${settingsOf(type).map(s => s.id).join(', ') || 'none'}`).join('; ')}.`,
        },
      },
      required: ['media_type', 'folder'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run({ media_type: mediaType, folder, name, options }, shape) {
      const type = types.find(({ id }) => id === mediaType)
      if (!type) throw new Error('There is no such media type.')
      const { library, created } = sandboxMoves.addLibrary({ mediaType, folder, name, options: checked(type, options) })
      return {
        library_id: library.id, name: shape.text(library.name), media_type: library.mediaType,
        root_path: clean(library.rootPath), created,
      }
    },
  }

  return [createLibrary]
}

module.exports = { sandboxTools }
