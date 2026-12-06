import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AndroidSettingsControls } from '../settings-controls'
import {
  ANDROID_SETTINGS_BRIDGE,
  connectAndroidSettings,
  type AndroidAccountSettings,
  type AndroidDeviceSettings,
  type AndroidSettingsReply,
  type AndroidSettingsRequest,
} from '@/app/lib/android-settings-channel'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { androidDomainVisible, runAndroidDomainWrite } from '@/app/lib/android-presentation'

const build = vi.hoisted(() => ({ android: true }))
vi.mock('@/app/lib/android-bundle', () => ({ get isAndroidBundle() { return build.android } }))

const device: AndroidDeviceSettings = {
  preferTasksOrg: false, notificationsAllowed: true, showChangeNotification: false, theme: 'system',
  proxyEnabled: false, proxyConfigured: false, distrustSystemCertificates: false,
  canResetCertificates: false, logToFile: false, verboseLogging: false,
}
const integration = { mode: 'both', availability: 'ready', automatic: true } as const
const account: AndroidAccountSettings = {
  matchesBoundAccount: true, useWebHome: false, activeConsent: true, hasEarlierWebData: false,
  notesEditor: 'native', notesEnabled: false, notesAutomaticNetwork: 'wifiOnly', notesSyncNowNetwork: 'any',
  widgetsEnabled: false, calendarWidgetsAvailable: true,
  integrations: { calendar: integration, contacts: integration, tasks: integration },
  syncInterval: -1, syncWifiOnly: false, hasLegacyWifiNetwork: false,
  canRecoverDeletedContacts: false, hasUnsyncedNotes: false, canRemoveAccount: true,
}

class FakeBridge extends EventTarget {
  commands: AndroidSettingsRequest[] = []

  constructor(private readonly onCommand: (command: AndroidSettingsRequest) => void = () => {}) { super() }

  postMessage(message: string) {
    const request = JSON.parse(message) as AndroidSettingsRequest
    this.commands.push(request)
    this.onCommand(request)
  }

  reply(reply: AndroidSettingsReply) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) }))
  }
}

function install(bridge: FakeBridge) {
  Object.defineProperty(window, ANDROID_SETTINGS_BRIDGE, { configurable: true, value: bridge })
}

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, ANDROID_SETTINGS_BRIDGE)
  build.android = true
})

describe('Android Settings', () => {
  it('keeps native controls disabled without a negotiated channel', () => {
    renderWithIntl(<AndroidSettingsControls />)
    expect(screen.getByText('Android controls are unavailable.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove Android account' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'Calendar' })).toBeDisabled()
  })

  it('opens the Notes settings row without enabling the editor', () => {
    renderWithIntl(<AndroidSettingsControls experimental />)
    expect(screen.getByRole('group', { name: 'Notes' })).toHaveAttribute('id', 'notes')
    expect(screen.getByRole('button', { name: 'Enable web Notes' })).toBeDisabled()
  })

  it('keeps other controls available while Birthdays waits for its server state', async () => {
    const bridge = new FakeBridge(command => {
      if (command.operation === 'readBirthdaysState') return
      const result = command.operation === 'readDeviceSettings' ? device : account
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderWithIntl(<AndroidSettingsControls experimental />)

    const birthdays = screen.getByRole('checkbox', { name: 'Birthdays calendar' })
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Home screen widgets' })).toBeEnabled())
    expect(birthdays).toBeDisabled()
    const request = bridge.commands.find(command => command.operation === 'readBirthdaysState')!
    bridge.reply({ version: 1, id: request.id, ok: true, result: { enabled: true } })
    await waitFor(() => expect(birthdays).toBeChecked())
    expect(birthdays).toBeEnabled()
  })

  it('negotiates bound snapshots and rereads native state after a typed write', async () => {
    let showChangeNotification = false
    const bridge = new FakeBridge(command => {
      if (command.operation === 'setChangeNotifications') showChangeNotification = command.args.enabled
      const result = command.operation === 'readDeviceSettings' ? { ...device, showChangeNotification }
        : command.operation === 'readAccountSettings' ? account : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderWithIntl(<AndroidSettingsControls />)

    const toggle = screen.getByRole('checkbox', { name: 'Show change notifications' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(bridge.commands.map(({ operation }) => operation)).toEqual([
      'readDeviceSettings', 'readAccountSettings', 'setChangeNotifications', 'readDeviceSettings', 'readAccountSettings',
    ])
    expect(bridge.commands[2]).toMatchObject({ version: 1, args: { enabled: true } })
  })

  it('settles an admitted write before hiding a domain and fences further writes until it returns', async () => {
    let currentAccount = account
    const bridge = new FakeBridge(command => {
      if (command.operation === 'setSystemSync') {
        currentAccount = { ...account, integrations: {
          ...account.integrations, [command.args.type]: { ...integration, mode: command.args.mode },
        } }
      }
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? currentAccount : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderWithIntl(<AndroidSettingsControls />)

    const calendar = screen.getByRole('combobox', { name: 'Calendar' })
    await waitFor(() => expect(calendar).toBeEnabled())
    await new Promise<void>(resolve => {
      void runAndroidDomainWrite('calendar', false, () => {
        fireEvent.change(calendar, { target: { value: 'androidOnly' } })
        expect(bridge.commands.some(command => command.operation === 'setSystemSync')).toBe(false)
        resolve()
        return Promise.resolve(true)
      })
    })
    await waitFor(() => expect(calendar).toHaveValue('androidOnly'))
    expect(androidDomainVisible('calendar')).toBe(false)
    expect(androidDomainVisible('tasks')).toBe(true)
    const write = vi.fn(async () => true)
    expect(await runAndroidDomainWrite('calendar', false, write)).toBe(false)
    expect(write).not.toHaveBeenCalled()

    fireEvent.change(calendar, { target: { value: 'both' } })
    await waitFor(() => expect(calendar).toHaveValue('both'))
    expect(await runAndroidDomainWrite('calendar', false, write)).toBe(true)
    expect(write).toHaveBeenCalledOnce()
  })

  it('leaves controls inactive if the snapshot belongs to a different account', async () => {
    const bridge = new FakeBridge(command => {
      bridge.reply({ version: 1, id: command.id, ok: true,
        result: command.operation === 'readDeviceSettings' ? device : { ...account, matchesBoundAccount: false },
      })
    })
    install(bridge)
    renderWithIntl(<AndroidSettingsControls />)
    await waitFor(() => expect(bridge.commands).toHaveLength(2))
    expect(screen.getByRole('button', { name: 'Open Android sync overview' })).toBeDisabled()
  })

  it('ignores a mismatched reply and rejects replies after an account boundary change', async () => {
    const bridge = new FakeBridge()
    install(bridge)
    const client = connectAndroidSettings()!
    try {
      const pending = client.request({ operation: 'openSyncOverview', args: {} })
      const outcome = expect(pending).rejects.toMatchObject({ code: 'stale' })
      bridge.reply({ version: 1, id: crypto.randomUUID(), ok: true, result: null })
      bumpAccountEpoch()
      bridge.reply({ version: 1, id: bridge.commands[0].id, ok: true, result: null })
      await outcome
    } finally {
      client.close()
    }
  })

  it('never connects in the browser even if a port with the same name exists', () => {
    build.android = false
    install(new FakeBridge())
    expect(connectAndroidSettings()).toBeNull()
  })
})
