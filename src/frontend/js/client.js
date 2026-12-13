/* global Jedison command */
window.addEventListener('DOMContentLoaded', () => {
  const logs = document.querySelector('#logs')
  const abort = document.querySelector('#abort')
  const explore = document.querySelector('#explore')
  abort.disabled = true
  const download = document.querySelector('#download')
  download.disabled = true
  const formContainer = document.querySelector('#form-container')

  const depsState = {}
  const dependencyRows = document.querySelectorAll('[data-dependency]')

  const updateDownloadButtonState = () => {
    const allInstalled = Object.values(depsState).every((status) => status && status.installed)
    download.disabled = !allInstalled || !abort.disabled
  }

  // dependencies.install() writes both binaries through one shared scratch dir
  // (binDir/.tmp) and wipes it at the start of every install — running two installs
  // at once would let the second one delete the first one's in-flight download.
  const anyDependencyInstalling = () => Object.values(depsState).some((status) => status && status.installing)

  const renderDependency = (name, status) => {
    const row = document.querySelector(`[data-dependency="${name}"]`)
    const badge = row.querySelector('[data-role="badge"]')
    const button = row.querySelector('[data-role="install-btn"]')
    const spinner = row.querySelector('[data-role="spinner"]')
    const label = row.querySelector('[data-role="btn-label"]')

    badge.className = 'badge'

    if (status.installing) {
      badge.classList.add('bg-info')
      badge.textContent = status.progressText || 'installing...'
      button.disabled = true
      spinner.classList.remove('d-none')
      return
    }

    spinner.classList.add('d-none')
    button.disabled = anyDependencyInstalling()

    if (!status.installed) {
      badge.classList.add('bg-danger')
      badge.textContent = 'not installed'
      label.textContent = 'Install'
    } else if (status.updateAvailable) {
      badge.classList.add('bg-warning')
      badge.textContent = `update available (${status.version} → ${status.latestVersion})`
      label.textContent = 'Update'
    } else {
      badge.classList.add('bg-success')
      const released = status.releaseDate ? ` (released ${status.releaseDate})` : ''
      const text = status.version ? `installed v${status.version}${released}` : 'installed'
      badge.textContent = status.checkingUpdate ? `${text} · checking for updates...` : text
      if (status.checkingUpdate) {
        const badgeSpinner = document.createElement('span')
        badgeSpinner.className = 'spinner-border spinner-border-sm me-1'
        badgeSpinner.setAttribute('aria-hidden', 'true')
        badge.prepend(badgeSpinner)
      }
      label.textContent = 'Install'
      // already installed and no update known — nothing for a click to do
      button.disabled = true
    }
  }

  const refreshStatus = async () => {
    // fast path (just a file-existence check): unlocks Download immediately, without
    // waiting on the slow version lookup below — yt-dlp's standalone binary can take
    // several seconds just to report `--version`
    const installedFlags = await window.api.invoke('dependencies:installed')
    for (const name of Object.keys(installedFlags)) {
      depsState[name] = { ...depsState[name], ...installedFlags[name], checkingUpdate: installedFlags[name].installed }
      renderDependency(name, depsState[name])
    }
    updateDownloadButtonState()

    // slow path: version + update info are purely informational and never gate Download
    const status = await window.api.invoke('dependencies:status')
    for (const name of Object.keys(status)) {
      depsState[name] = { ...depsState[name], ...status[name] }
      renderDependency(name, depsState[name])

      if (status[name].installed) {
        window.api.invoke('dependencies:check-update', { name, installedVersion: status[name].version })
          .then((update) => {
            depsState[name] = { ...depsState[name], ...update }
          })
          .finally(() => {
            depsState[name] = { ...depsState[name], checkingUpdate: false }
            renderDependency(name, depsState[name])
          })
      } else {
        depsState[name] = { ...depsState[name], checkingUpdate: false }
        renderDependency(name, depsState[name])
      }
    }
  }

  const renderAllDependencies = () => {
    Object.keys(depsState).forEach((name) => renderDependency(name, depsState[name]))
  }

  dependencyRows.forEach((row) => {
    const name = row.dataset.dependency
    const button = row.querySelector('[data-role="install-btn"]')

    button.addEventListener('click', async () => {
      depsState[name] = { ...depsState[name], installing: true, progressText: 'installing...' }
      // re-render every row, not just this one — the sibling's button needs to disable too
      renderAllDependencies()

      try {
        await window.api.invoke('dependencies:install', { name })
      } catch (error) {
        alert(`Failed to install ${name}: ${error.message}`)
      } finally {
        depsState[name] = { ...depsState[name], installing: false }
        await refreshStatus()
      }
    })
  })

  window.api.on('dependencies:progress', (event, { name, phase, percent }) => {
    const progressText = percent === null || percent === undefined ? `${phase}...` : `${phase}... ${percent}%`
    depsState[name] = { ...depsState[name], installing: true, progressText }
    renderAllDependencies()
  })

  refreshStatus()

  // The form shows Video/Audio/Captions/Comments as one inline checkbox group (Jedison only
  // lays out array checkboxes inline); the backend and MCP keep the flat include* booleans.
  const INCLUDE_KEYS = { video: 'includeVideo', audio: 'includeAudio', captions: 'includeCaptions', comments: 'includeComments' }

  const toFormData = (config) => {
    if (!config) return undefined
    if (Array.isArray(config.include)) {
      const { sleepBetweenRequests, ...rest } = config
      return rest
    }
    const { media, sleepBetweenRequests, ...rest } = config
    const flags = { ...rest, includeVideo: rest.includeVideo || media === 'video', includeAudio: rest.includeAudio || media === 'audio' }
    const include = Object.keys(INCLUDE_KEYS).filter((key) => flags[INCLUDE_KEYS[key]])
    for (const flag of Object.values(INCLUDE_KEYS)) delete rest[flag]
    return { ...rest, include }
  }

  const toConfig = ({ include, ...rest }) => {
    const config = { ...rest }
    for (const [key, flag] of Object.entries(INCLUDE_KEYS)) config[flag] = include.includes(key)
    return config
  }

  const jedisonForm = new Jedison.Create({
    container: formContainer,
    theme: new Jedison.ThemeBootstrap5(),
    iconLib: 'bootstrap-icons',
    data: toFormData(window.storage.loadLastConfig()),
    schema: {
      type: 'object',
      additionalProperties: false,
      title: 'Youtube Downloader',
      properties: {
        url: {
          type: 'string',
          title: 'URL',
          minLength: 1,
          default: 'https://www.youtube.com/watch?v=wpJYQf5uJ4w&list=PLUhYAiEwD-whqQ2Ak4wBJxO6WnS15l8AN'
        },
        include: {
          type: 'array',
          title: 'Include',
          uniqueItems: true,
          items: {
            type: 'string',
            enum: ['video', 'audio', 'captions', 'comments'],
            'x-enumTitles': ['Video', 'Audio', 'Captions', 'Comments']
          },
          'x-format': 'checkboxes-inline',
          default: []
        },
        audioFormat: {
          type: 'string',
          title: 'Audio Format',
          enum: ['m4a', 'mp3'],
          'x-enumTitles': ['M4A (original quality)', 'MP3 (re-encoded, lossy)'],
          default: 'm4a'
        },
        minLikes: {
          type: 'integer',
          title: 'Minimum Likes (comments)',
          minimum: 0,
          default: 0
        },
        minTextLength: {
          type: 'integer',
          title: 'Minimum Text Length (comments)',
          minimum: 0,
          default: 0
        },
        cookiesFromBrowser: {
          type: 'string',
          title: 'Cookies From Browser (fixes "Sign in to confirm you\'re not a bot")',
          enum: ['none', 'firefox', 'chrome', 'safari', 'edge', 'brave'],
          'x-enumTitles': ['None', 'Firefox', 'Chrome', 'Safari', 'Edge', 'Brave'],
          default: 'none'
        }
      },
      required: ['url', 'include', 'audioFormat', 'minLikes', 'minTextLength', 'cookiesFromBrowser']
    }
  })

  jedisonForm.on('change', () => {
    window.storage.saveLastConfig(jedisonForm.getValue())
  })

  window.api.on('command', (event, message) => {
    command.value = message
  })

  window.api.on('logs', (event, message) => {
    logs.value += message.message + '\n'
    logs.scrollTop = logs.scrollHeight
  })

  window.api.on('exit', () => {
    abort.disabled = true
    updateDownloadButtonState()
  })

  download.addEventListener('click', () => {
    const errors = jedisonForm.getErrors()
    if (errors.length) {
      alert('Please check the form data')
    } else {
      download.disabled = true
      abort.disabled = false
      window.api.send('download', toConfig(jedisonForm.getValue()))
    }
  })

  abort.addEventListener('click', () => {
    window.api.send('abort')
  })

  explore.addEventListener('click', () => {
    window.api.send('explore')
  })
})
