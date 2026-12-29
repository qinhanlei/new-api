/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, afterEach, expect, test, vi } from 'vitest'

import { api } from '@/lib/api'
import { ROLE } from '@/lib/roles'
import { useAuthStore } from '@/stores/auth-store'

import { AssetBrowser } from '../components/asset-browser'
import { AssetCreateDialog } from '../components/asset-create-dialog'
import { AssetGroupDialog } from '../components/asset-group-dialog'
import { AssetReplicasDialog } from '../components/asset-replicas-dialog'
import { AssetValidationDialog } from '../components/asset-validation-dialog'
import { Assets } from '../index'
import { deriveAssetName } from '../lib/asset-source'
import { assetValidationH5Link } from '../lib/validation'
import type { Asset, AssetGroup, AssetValidationSummary } from '../types'

function validationRecord(
  overrides: Partial<AssetValidationSummary> = {}
): AssetValidationSummary {
  return {
    SessionId: 'validation-na-one',
    Name: 'Alice',
    Status: 'pending',
    ChannelId: 7,
    ChannelName: 'Portrait channel',
    ProjectName: 'default',
    CanPoll: true,
    CanContinue: true,
    NeedsReview: false,
    BindingPending: false,
    CanArchive: false,
    ArchivedAt: 0,
    CreatedAt: 0,
    LastCheckedAt: 0,
    ExpiresAt: Date.now() / 1000 + 1800,
    ...overrides,
  }
}

const group: AssetGroup = {
  Id: 'group-one',
  Name: 'Avatars',
  Description: '',
  ProjectName: 'default',
  GroupType: 'AIGC',
  UserId: 23,
}
const replicaAsset: Asset = {
  Id: 'asset-na-avatar',
  Name: 'Avatar',
  GroupId: group.Id,
  ProjectName: 'default',
  AssetType: 'Image',
  Status: 'Active',
  URL: 'asset://asset-na-avatar',
  UserId: 23,
}
const failedReplica = {
  channel_id: 7,
  channel_name: 'Video channel',
  status: 'Failed',
  error_code: 'UpstreamInvalidResponse',
  error_message: 'The upstream material response was not valid JSON',
  last_attempt_at: 0,
  can_retry: true,
}
let client: QueryClient

async function renderAssetsPage() {
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/asset-library',
    component: Assets,
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/asset-library'] }),
  })
  await router.load()
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  return router
}

beforeEach(() => {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  vi.spyOn(api, 'get').mockResolvedValue({
    data: {
      success: true,
      data: {
        enabled: true,
        size_limits_mb: { image: 30, video: 200, audio: 15 },
      },
    },
  })
})
afterEach(() => {
  client.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  useAuthStore.getState().auth.reset()
})

test('replica resync preserves the asset and owner, prevents duplicate requests, and refreshes its status', async () => {
  const user = userEvent.setup()
  useAuthStore.getState().auth.setUser({
    id: 1,
    username: 'admin',
    role: ROLE.ADMIN,
    permissions: {
      admin_permissions: { channel: { read: true, write: true } },
    },
  })
  let queued = false
  const get = vi.spyOn(api, 'get').mockImplementation(async () => ({
    data: {
      success: true,
      data: [
        queued
          ? {
              ...failedReplica,
              status: 'Processing',
              error_code: '',
              error_message: '',
              can_retry: false,
            }
          : failedReplica,
        {
          ...failedReplica,
          channel_id: 6,
          channel_name: 'Ready channel',
          status: 'Active',
          error_code: '',
          error_message: '',
          can_retry: false,
        },
      ],
    },
  }))
  let complete!: (value: { data: { success: boolean; data: null } }) => void
  const post = vi.spyOn(api, 'post').mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve
      })
  )
  render(
    <QueryClientProvider client={client}>
      <AssetReplicasDialog
        asset={replicaAsset}
        scope={{ userId: 23 }}
        onClose={vi.fn()}
      />
    </QueryClientProvider>
  )
  const retry = await screen.findByRole('button', {
    name: 'Resync Video channel',
  })
  expect(screen.getAllByRole('columnheader')).toHaveLength(3)
  expect(
    within(screen.getByRole('cell', { name: /^Failed/ })).getByRole('button', {
      name: 'Resync Video channel',
    })
  ).toBe(retry)
  expect(
    screen.queryByRole('button', { name: 'Resync Ready channel' })
  ).not.toBeInTheDocument()
  await user.click(retry)
  expect(retry).toBeDisabled()
  await user.click(retry)
  expect(post).toHaveBeenCalledOnce()
  expect(post).toHaveBeenCalledWith(
    '/api/assets/asset-na-avatar/replicas/7/retry',
    undefined,
    expect.objectContaining({ params: { user_id: 23 } })
  )
  await act(async () => {
    queued = true
    complete({ data: { success: true, data: null } })
  })
  expect(await screen.findByText('Processing')).toBeVisible()
  expect(screen.getByText('Ready')).toBeVisible()
  expect(
    screen.queryByRole('button', { name: 'Resync Video channel' })
  ).not.toBeInTheDocument()
  expect(get).toHaveBeenCalledWith(
    '/api/assets/asset-na-avatar/replicas',
    expect.objectContaining({ params: { user_id: 23 } })
  )
})

test('rejected replica resync keeps the stored error visible and allows another attempt', async () => {
  const user = userEvent.setup()
  useAuthStore
    .getState()
    .auth.setUser({ id: 1, username: 'root', role: ROLE.SUPER_ADMIN })
  vi.spyOn(api, 'get').mockResolvedValue({
    data: { success: true, data: [failedReplica] },
  })
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: { success: false, message: 'Upstream project is unavailable' },
  })
  const error = vi.spyOn(toast, 'error')
  render(
    <QueryClientProvider client={client}>
      <AssetReplicasDialog
        asset={replicaAsset}
        scope={{ userId: 23 }}
        onClose={vi.fn()}
      />
    </QueryClientProvider>
  )
  const retry = await screen.findByRole('button', {
    name: 'Resync Video channel',
  })
  await user.click(retry)
  await waitFor(() =>
    expect(error).toHaveBeenCalledWith('Upstream project is unavailable')
  )
  expect(retry).toBeEnabled()
  expect(
    screen.getByText(
      'UpstreamInvalidResponse: The upstream material response was not valid JSON'
    )
  ).toBeVisible()
  expect(screen.getByText('Failed')).toBeVisible()
  await user.click(retry)
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2))
})

test('a size-rejected replica shows the file size and current channel limit', async () => {
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: [
        {
          ...failedReplica,
          error_code: 'FileSizeTooLarge',
          error_message: "Material exceeds this channel's size limit",
          file_size_bytes: 50000001,
          current_limit_bytes: 50000000,
        },
      ],
    },
  })
  render(
    <QueryClientProvider client={client}>
      <AssetReplicasDialog
        asset={replicaAsset}
        scope={{ userId: 23 }}
        onClose={vi.fn()}
      />
    </QueryClientProvider>
  )
  expect(
    await screen.findByText(
      'File: 50,000,001 bytes; current channel limit: 50,000,000 bytes'
    )
  ).toBeVisible()
  expect(
    screen.getByText(
      "FileSizeTooLarge: Material exceeds this channel's size limit"
    )
  ).toBeVisible()
})

test('a result arriving after close cannot replace or close a reopened verification', async () => {
  const user = userEvent.setup()
  vi.mocked(api.get).mockImplementation(async (url) => ({
    data: {
      success: true,
      data: url.endsWith('/channels')
        ? [{ Id: 7, Name: 'Portrait channel' }]
        : validationRecord(),
    },
  }))
  let finish!: (response: unknown) => void
  const created = vi.fn()
  vi.spyOn(api, 'post').mockImplementation(async (_url, _body, options) => {
    const action = (options?.params as { Action?: string })?.Action
    if (action === 'GetVisualValidateResult') {
      return new Promise((resolve) => {
        finish = resolve
      })
    }
    return {
      data: {
        success: true,
        data: {
          ...validationRecord(),
          BytedToken: 'validation-na-two',
          Name: 'Bob',
          H5Link: 'https://verify.example/bob',
        },
      },
    }
  })
  const first = render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='default'
        scope={{}}
        initialSession={validationRecord()}
        onClose={vi.fn()}
        onCreated={created}
      />
    </QueryClientProvider>
  )
  await user.click(
    await screen.findByRole('button', {
      name: 'Continue verification for Alice',
    })
  )
  first.unmount()
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={created}
      />
    </QueryClientProvider>
  )
  await user.type(await screen.findByLabelText('Name'), 'Bob')
  await user.click(screen.getByRole('button', { name: 'Start verification' }))
  expect(
    await screen.findByRole('button', { name: 'Open verification' })
  ).toHaveAttribute('href', 'https://verify.example/bob?lng=en')
  await act(async () =>
    finish({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          BytedToken: 'validation-na-one',
          Status: 'created',
          GroupId: 'group-alice',
        },
      },
    })
  )
  expect(screen.getByRole('dialog')).toHaveTextContent('Bob')
  expect(
    screen.getByRole('button', { name: 'Open verification' })
  ).toHaveAttribute('href', 'https://verify.example/bob?lng=en')
  expect(created).not.toHaveBeenCalled()
})

test.each([
  { role: ROLE.ADMIN, write: false },
  { role: ROLE.USER, write: true },
])(
  'replica resync is hidden without administrative channel write access (%j)',
  async ({ role, write }) => {
    useAuthStore.getState().auth.setUser({
      id: 1,
      username: 'viewer',
      role,
      permissions: { admin_permissions: { channel: { read: true, write } } },
    })
    vi.spyOn(api, 'get').mockResolvedValue({
      data: { success: true, data: [failedReplica] },
    })
    const post = vi.spyOn(api, 'post')
    render(
      <QueryClientProvider client={client}>
        <AssetReplicasDialog
          asset={replicaAsset}
          scope={{ userId: 23 }}
          onClose={vi.fn()}
        />
      </QueryClientProvider>
    )
    expect(await screen.findByText('Failed')).toBeVisible()
    expect(
      screen.queryByRole('button', { name: /Resync/ })
    ).not.toBeInTheDocument()
    expect(post).not.toHaveBeenCalled()
  }
)

test.each([
  [
    {
      url: 'https://example.com/folder/%E5%9B%BE%20%E7%89%87.png?token=secret#preview',
    },
    '图 片.png',
  ],
  [{ url: 'https://example.com/folder/clip.mp4/' }, 'clip.mp4'],
  [{ url: 'https://example.com/folder/clip.mp4%2F' }, 'clip.mp4'],
  [{ url: 'https://example.com/folder/a%2Fb%5Cc%0A.png' }, 'c.png'],
  [{ url: 'https://example.com/a%252Fb.png' }, 'a%2Fb.png'],
  [{ url: 'https://example.com/?name=ignored.png' }, ''],
  [{ url: 'https://example.com/folder/%2E' }, ''],
  [{ url: 'https://example.com/%2F' }, ''],
  [{ fileName: 'folder\\ image\u0000.png ' }, 'image.png'],
  [{ fileName: `${'😀'.repeat(65)}.png` }, '😀'.repeat(64)],
])(
  'automatic asset names follow the source basename rules (%j)',
  (source, expected) => {
    expect(deriveAssetName(source)).toBe(expected)
  }
)

test('URL import derives a name when left blank and lets the server identify the media', async () => {
  const user = userEvent.setup()
  const success = vi.spyOn(toast, 'success')
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: { success: true, data: { Id: 'asset-one' } },
  })
  render(
    <QueryClientProvider client={client}>
      <AssetCreateDialog
        group={group}
        scope={{ userId: 23 }}
        onClose={vi.fn()}
      />
    </QueryClientProvider>
  )
  await user.type(
    screen.getByLabelText('Asset URL'),
    'https://example.com/%E4%BA%A7%E5%93%81%20%E5%9B%BE.png?token=private#preview'
  )
  await user.click(screen.getByRole('button', { name: 'Add asset' }))
  await waitFor(() => expect(post).toHaveBeenCalledOnce())
  expect(post).toHaveBeenCalledWith(
    '/api/assets/actions',
    {
      GroupId: group.Id,
      ProjectName: group.ProjectName,
      Name: '产品 图.png',
      URL: 'https://example.com/%E4%BA%A7%E5%93%81%20%E5%9B%BE.png?token=private#preview',
    },
    expect.objectContaining({
      params: expect.objectContaining({ user_id: 23 }),
    })
  )
  expect(success).toHaveBeenCalledWith('Asset submitted for processing')
})

test('URL import preserves form input after a rejected response and retries the official action', async () => {
  const user = userEvent.setup()
  const close = vi.fn()
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce({
      data: { success: false, message: 'Asset source is unavailable' },
    })
    .mockResolvedValueOnce({
      data: { success: true, data: { Id: 'asset-one' } },
    })
  render(
    <QueryClientProvider client={client}>
      <AssetCreateDialog group={group} scope={{ userId: 23 }} onClose={close} />
    </QueryClientProvider>
  )
  await user.type(screen.getByLabelText('Name'), 'Dancing avatar')
  await user.type(
    screen.getByLabelText('Asset URL'),
    'https://example.com/avatar.png'
  )
  await user.click(screen.getByRole('button', { name: 'Add asset' }))
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1))
  expect(close).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Name')).toHaveValue('Dancing avatar')
  expect(screen.getByLabelText('Asset URL')).toHaveValue(
    'https://example.com/avatar.png'
  )
  await user.click(screen.getByRole('button', { name: 'Add asset' }))
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(post).toHaveBeenLastCalledWith(
    '/api/assets/actions',
    {
      GroupId: 'group-one',
      ProjectName: 'default',
      Name: 'Dancing avatar',
      URL: 'https://example.com/avatar.png',
    },
    expect.objectContaining({
      params: {
        Action: 'CreateAsset',
        Version: '2024-01-01',
        user_id: 23,
        all_users: undefined,
      },
    })
  )
})

test('file upload derives its name and leaves media identification to the server', async () => {
  const user = userEvent.setup()
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValue({ data: { success: true, data: { Id: 'asset-one' } } })
  render(
    <QueryClientProvider client={client}>
      <AssetCreateDialog group={group} scope={{}} onClose={vi.fn()} />
    </QueryClientProvider>
  )
  expect(screen.getByRole('button', { name: 'Add asset' })).toBeDisabled()
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
  expect(post).not.toHaveBeenCalled()
  const file = new File(['sound'], 'voice.wav', { type: 'audio/wav' })
  await user.upload(screen.getByLabelText('File'), file)
  await user.click(screen.getByRole('button', { name: 'Add asset' }))
  await waitFor(() => expect(post).toHaveBeenCalledOnce())
  const [url, body] = post.mock.calls[0]
  expect(url).toBe('/api/assets/upload')
  expect(body).toBeInstanceOf(FormData)
  expect((body as FormData).get('file')).toBe(file)
  expect((body as FormData).has('AssetType')).toBe(false)
  expect((body as FormData).get('Name')).toBe('voice.wav')
  expect((body as FormData).has('URL')).toBe(false)
  expect((body as FormData).get('GroupId')).toBe('group-one')
})

test.each([
  { type: 'Image', mime: 'image/png', size: 999999, allowed: true },
  { type: 'Image', mime: 'image/png', size: 1000000, allowed: false },
  { type: 'Video', mime: 'video/mp4', size: 1000000, allowed: true },
  { type: 'Video', mime: 'video/mp4', size: 1000001, allowed: false },
  { type: 'Audio', mime: 'audio/wav', size: 1000000, allowed: true },
  { type: 'Audio', mime: 'audio/wav', size: 1000001, allowed: false },
  { type: 'Audio', mime: 'audio/wav', size: 0, allowed: false },
])(
  'file admission uses the server limit ($type, $size bytes)',
  async ({ type, mime, size, allowed }) => {
    const user = userEvent.setup()
    vi.mocked(api.get).mockResolvedValue({
      data: {
        success: true,
        data: {
          enabled: true,
          size_limits_mb: { image: 1, video: 1, audio: 1 },
        },
      },
    })
    const post = vi.spyOn(api, 'post').mockResolvedValue({
      data: { success: true, data: { Id: 'asset-one' } },
    })
    render(
      <QueryClientProvider client={client}>
        <AssetCreateDialog group={group} scope={{}} onClose={vi.fn()} />
      </QueryClientProvider>
    )
    await user.type(screen.getByLabelText('Name'), 'Media')
    const hint =
      type === 'Image'
        ? 'File size must be less than 1 MB.'
        : 'File size must not exceed 1 MB.'
    expect(
      await screen.findByText('Images < 1 MB · Video ≤ 1 MB · Audio ≤ 1 MB')
    ).toBeVisible()
    await user.upload(
      screen.getByLabelText('File'),
      new File([new Uint8Array(size)], 'media', { type: mime })
    )
    await user.click(screen.getByRole('button', { name: 'Add asset' }))
    if (allowed) {
      await waitFor(() => expect(post).toHaveBeenCalledOnce())
      expect(post.mock.calls[0][0]).toBe('/api/assets/upload')
    } else {
      expect(await screen.findByRole('alert')).toHaveTextContent(
        size === 0 ? 'The file is empty.' : hint
      )
      expect(screen.getByLabelText('File')).toHaveAttribute(
        'aria-invalid',
        'true'
      )
      expect(post).not.toHaveBeenCalled()
    }
  }
)

test('removing a file restores the URL draft without replacing a manual name', async () => {
  const user = userEvent.setup()
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValue({ data: { success: true, data: { Id: 'asset-one' } } })
  render(
    <QueryClientProvider client={client}>
      <AssetCreateDialog group={group} scope={{}} onClose={vi.fn()} />
    </QueryClientProvider>
  )
  const urlInput = screen.getByLabelText('Asset URL')
  await waitFor(() => expect(urlInput).toHaveFocus())
  await user.type(urlInput, 'https://example.com/original.png')
  expect(screen.getByLabelText('Name')).toHaveAttribute(
    'placeholder',
    'original.png'
  )
  await user.type(screen.getByLabelText('Name'), 'Product')
  await user.upload(
    screen.getByLabelText('File'),
    new File(['image'], 'product.png', { type: 'image/png' })
  )
  expect(urlInput).toBeDisabled()
  expect(urlInput).toHaveValue('https://example.com/original.png')
  expect(screen.getByLabelText('Name')).toHaveValue('Product')
  fireEvent.change(screen.getByLabelText('File'), { target: { files: [] } })
  expect(screen.getByText('product.png')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Remove file' }))
  expect(urlInput).toBeEnabled()
  expect(screen.getByLabelText('Name')).toHaveValue('Product')
  await user.clear(screen.getByLabelText('Name'))
  expect(screen.getByLabelText('Name')).toHaveAttribute(
    'placeholder',
    'original.png'
  )
  await user.click(screen.getByRole('button', { name: 'Add asset' }))
  await waitFor(() => expect(post).toHaveBeenCalledOnce())
  expect(post).toHaveBeenCalledWith(
    '/api/assets/actions',
    expect.objectContaining({
      Name: 'original.png',
      URL: 'https://example.com/original.png',
    }),
    expect.anything()
  )
})

test('invalid drops preserve the selected file, and the same file can be selected again', async () => {
  const user = userEvent.setup()
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValue({ data: { success: true, data: { Id: 'asset-one' } } })
  render(
    <QueryClientProvider client={client}>
      <AssetCreateDialog group={group} scope={{}} onClose={vi.fn()} />
    </QueryClientProvider>
  )
  const input = screen.getByLabelText('File')
  const dropZone = input.closest('[data-slot="file-picker"]') as HTMLElement
  const file = new File(['image'], 'product.png', { type: 'image/png' })
  await user.upload(input, file)
  fireEvent.drop(dropZone, { dataTransfer: { files: [file, file] } })
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Select one file at a time.'
  )
  expect(screen.getByText('product.png')).toBeVisible()
  fireEvent.drop(dropZone, {
    dataTransfer: {
      files: [new File(['pdf'], 'book.pdf', { type: 'application/pdf' })],
    },
  })
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Only image, video, and audio files are supported.'
  )
  expect(screen.getByText('product.png')).toBeVisible()
  await user.upload(input, file)
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Add asset' }))
  await waitFor(() => expect(post).toHaveBeenCalledOnce())
  expect((post.mock.calls[0][1] as FormData).get('file')).toBe(file)
})

test.each([
  { name: 'opaque', mime: '', size: 2000000, allowed: true },
  {
    name: 'container.mp4',
    mime: 'application/octet-stream',
    size: 2000000,
    allowed: true,
  },
  { name: 'container.mp4', mime: 'audio/mp4', size: 2000000, allowed: true },
  { name: 'container.m4a', mime: '', size: 2000000, allowed: true },
  {
    name: 'container.m4a',
    mime: 'application/octet-stream',
    size: 2000000,
    allowed: true,
  },
  { name: 'container.m4b', mime: '', size: 2000000, allowed: true },
  {
    name: 'container.m4v',
    mime: 'application/octet-stream',
    size: 2000000,
    allowed: true,
    video: 1,
    audio: 3,
  },
  { name: 'container.m4a', mime: 'audio/x-m4a', size: 2000000, allowed: true },
  { name: 'container.m4b', mime: 'audio/m4b', size: 2000000, allowed: true },
  { name: 'container.m4v', mime: 'audio/x-m4v', size: 2000000, allowed: true },
  {
    name: 'container.m4v',
    mime: 'video/x-m4v',
    size: 2000000,
    allowed: true,
    video: 1,
    audio: 3,
  },
  {
    name: 'opaque',
    mime: 'application/octet-stream',
    size: 3000001,
    allowed: false,
  },
  { name: 'image.PNG', mime: '', size: 1000000, allowed: false },
])(
  'unknown file types use the largest configured limit ($name, $mime, $size bytes)',
  async ({ name, mime, size, allowed, video = 3, audio = 1 }) => {
    const user = userEvent.setup({ applyAccept: false })
    vi.mocked(api.get).mockResolvedValue({
      data: {
        success: true,
        data: {
          enabled: true,
          size_limits_mb: { image: 1, video, audio },
        },
      },
    })
    const post = vi
      .spyOn(api, 'post')
      .mockResolvedValue({ data: { success: true, data: { Id: 'asset-one' } } })
    render(
      <QueryClientProvider client={client}>
        <AssetCreateDialog group={group} scope={{}} onClose={vi.fn()} />
      </QueryClientProvider>
    )
    await screen.findByText(
      `Images < 1 MB · Video ≤ ${video} MB · Audio ≤ ${audio} MB`
    )
    await user.upload(
      screen.getByLabelText('File'),
      new File([new Uint8Array(size)], name, { type: mime })
    )
    if (allowed) {
      await user.click(screen.getByRole('button', { name: 'Add asset' }))
      await waitFor(() => expect(post).toHaveBeenCalledOnce())
      expect((post.mock.calls[0][1] as FormData).has('AssetType')).toBe(false)
      expect((post.mock.calls[0][1] as FormData).get('Name')).toBe(name)
    } else {
      expect(screen.getByRole('alert')).toHaveTextContent(
        name === 'image.PNG'
          ? 'File size must be less than 1 MB.'
          : 'File size must not exceed 3 MB.'
      )
      expect(screen.getByRole('button', { name: 'Add asset' })).toBeDisabled()
      expect(post).not.toHaveBeenCalled()
    }
  }
)

test('manual names validate Unicode code points without silently truncating input', async () => {
  const user = userEvent.setup()
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValue({ data: { success: true, data: { Id: 'asset-one' } } })
  render(
    <QueryClientProvider client={client}>
      <AssetCreateDialog group={group} scope={{}} onClose={vi.fn()} />
    </QueryClientProvider>
  )
  await user.type(
    screen.getByLabelText('Asset URL'),
    'https://example.com/download'
  )
  fireEvent.change(screen.getByLabelText('Name'), {
    target: { value: '😀'.repeat(65) },
  })
  await user.click(screen.getByRole('button', { name: 'Add asset' }))
  expect(
    await screen.findByText('Name must not exceed 64 characters')
  ).toBeVisible()
  expect(screen.getByLabelText('Name')).toHaveValue('😀'.repeat(65))
  expect(post).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Name'), {
    target: { value: ` \u0085${'😀'.repeat(64)}\u0085 ` },
  })
  await user.click(screen.getByRole('button', { name: 'Add asset' }))
  await waitFor(() => expect(post).toHaveBeenCalledOnce())
  expect(post).toHaveBeenCalledWith(
    '/api/assets/actions',
    expect.objectContaining({ Name: '😀'.repeat(64) }),
    expect.anything()
  )
})

test('pending uploads lock the draft and dismissal, prevent duplicate requests, and keep files after failure', async () => {
  const user = userEvent.setup()
  const close = vi.fn()
  let rejectUpload!: (reason: Error) => void
  const post = vi
    .spyOn(api, 'post')
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectUpload = reject
        })
    )
    .mockResolvedValueOnce({
      data: { success: true, data: { Id: 'asset-one' } },
    })
  render(
    <QueryClientProvider client={client}>
      <AssetCreateDialog group={group} scope={{}} onClose={close} />
    </QueryClientProvider>
  )
  const input = screen.getByLabelText('File')
  const file = new File(['image'], 'product.png', { type: 'image/png' })
  await user.type(
    screen.getByLabelText('Asset URL'),
    'https://example.com/original'
  )
  await user.type(screen.getByLabelText('Name'), 'Handwritten')
  await user.upload(input, file)
  const form = screen.getByLabelText('Name').closest('form') as HTMLFormElement
  fireEvent.submit(form)
  fireEvent.submit(form)
  await waitFor(() => expect(post).toHaveBeenCalledOnce())
  expect(screen.getByRole('button', { name: 'Uploading...' })).toBeDisabled()
  for (const label of ['Asset URL', 'Name', 'File']) {
    expect(screen.getByLabelText(label)).toBeDisabled()
  }
  for (const name of ['Choose another file', 'Remove file', 'Cancel']) {
    expect(screen.getByRole('button', { name })).toBeDisabled()
  }
  fireEvent.drop(input.closest('[data-slot="file-picker"]') as HTMLElement, {
    dataTransfer: {
      files: [new File(['audio'], 'another.wav', { type: 'audio/wav' })],
    },
  })
  await user.keyboard('{Escape}')
  expect(close).not.toHaveBeenCalled()
  await act(async () => rejectUpload(new Error('Upload interrupted')))
  expect(screen.getByText('product.png')).toBeVisible()
  expect(screen.getByLabelText('Name')).toHaveValue('Handwritten')
  expect(screen.getByLabelText('Asset URL')).toHaveValue(
    'https://example.com/original'
  )
  await user.click(await screen.findByRole('button', { name: 'Add asset' }))
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect((post.mock.calls[1][1] as FormData).get('file')).toBe(file)
  expect((post.mock.calls[1][1] as FormData).get('Name')).toBe('Handwritten')
})

test('incomplete size configuration blocks URL submissions', async () => {
  const user = userEvent.setup()
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: { enabled: true, size_limits_mb: { image: 30, video: 200 } },
    },
  })
  const post = vi.spyOn(api, 'post')
  render(
    <QueryClientProvider client={client}>
      <AssetCreateDialog group={group} scope={{}} onClose={vi.fn()} />
    </QueryClientProvider>
  )
  await user.type(
    screen.getByLabelText('Asset URL'),
    'https://example.com/download'
  )
  expect(screen.getByRole('button', { name: 'Add asset' })).toBeDisabled()
  expect(post).not.toHaveBeenCalled()
})

test('failed limit loading blocks submission and retry preserves the asset draft', async () => {
  const user = userEvent.setup()
  const post = vi.spyOn(api, 'post')
  vi.mocked(api.get).mockRejectedValueOnce(new Error('Limits unavailable'))
  render(
    <QueryClientProvider client={client}>
      <AssetCreateDialog group={group} scope={{}} onClose={vi.fn()} />
    </QueryClientProvider>
  )
  await user.type(screen.getByLabelText('Name'), 'Media')
  await user.type(
    screen.getByLabelText('Asset URL'),
    'https://example.com/media'
  )
  expect(await screen.findByText('Limits unavailable')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Add asset' })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  expect(
    await screen.findByText('Images < 30 MB · Video ≤ 200 MB · Audio ≤ 15 MB')
  ).toBeVisible()
  expect(screen.getByLabelText('Name')).toHaveValue('Media')
  expect(screen.getByRole('button', { name: 'Add asset' })).toBeEnabled()
  expect(post).not.toHaveBeenCalled()
})

test('group creation uses GroupType and selected owner', async () => {
  const user = userEvent.setup()
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValue({ data: { success: true, data: { Id: 'group-new' } } })
  render(
    <QueryClientProvider client={client}>
      <AssetGroupDialog
        project='studio'
        scope={{ userId: 23 }}
        onClose={vi.fn()}
      />
    </QueryClientProvider>
  )
  await user.type(screen.getByLabelText('Name'), 'People')
  await user.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(post).toHaveBeenCalledOnce())
  expect(post).toHaveBeenCalledWith(
    '/api/assets/actions',
    { ProjectName: 'studio', GroupType: 'AIGC', Name: 'People' },
    expect.objectContaining({
      params: expect.objectContaining({
        Action: 'CreateAssetGroup',
        user_id: 23,
      }),
    })
  )
})

test('group selection survives refresh and failed deletion leaves confirmation open', async () => {
  const user = userEvent.setup()
  const post = vi
    .spyOn(api, 'post')
    .mockImplementation(async (_url, _body, options) => {
      if (
        (options?.params as { Action?: string } | undefined)?.Action ===
        'DeleteAsset'
      ) {
        return { data: { success: false, message: 'Asset is in use' } }
      }
      if (
        (options?.params as { Action?: string } | undefined)?.Action ===
        'ListAssetGroups'
      ) {
        return {
          data: {
            success: true,
            data: {
              Items: [group, { ...group, Id: 'group-two', Name: 'Products' }],
            },
          },
        }
      }
      return {
        data: {
          success: true,
          data: {
            Items: [
              {
                Id: 'asset-one',
                GroupId: 'group-two',
                ProjectName: 'default',
                Name: 'Product',
                Status: 'Active',
                AssetType: 'Image',
                URL: 'https://example.com/product.png',
              },
            ],
            TotalCount: 1,
          },
        },
      }
    })
  render(
    <QueryClientProvider client={client}>
      <AssetBrowser project='default' scope={{}} admin={false} />
    </QueryClientProvider>
  )
  await screen.findByRole('option', { name: 'Products' })
  await user.selectOptions(
    await screen.findByLabelText('Asset group'),
    'group-two'
  )
  await act(() => client.invalidateQueries({ queryKey: ['assets'] }))
  expect(screen.getByLabelText('Asset group')).toHaveValue('group-two')
  await waitFor(() => expect(client.isFetching()).toBe(0))
  await user.click(
    await screen.findByRole('button', { name: 'Delete Product' })
  )
  const dialog = await screen.findByRole('alertdialog')
  await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'Asset is in use'
  )
  expect(screen.getByRole('alertdialog')).toBeVisible()
  expect(post).toHaveBeenCalledWith(
    '/api/assets/actions',
    { ProjectName: 'default', Id: 'asset-one' },
    expect.objectContaining({
      params: expect.objectContaining({ Action: 'DeleteAsset' }),
    })
  )
})

test.each(['Rename', 'Delete group', 'Add asset'])(
  '%s keeps its original group when a refresh removes that group',
  async (action) => {
    const user = userEvent.setup()
    let items = [group, { ...group, Id: 'group-two', Name: 'Products' }]
    const post = vi
      .spyOn(api, 'post')
      .mockImplementation(async (_url, _body, options) => {
        const requestAction = (
          options?.params as { Action?: string } | undefined
        )?.Action
        if (requestAction === 'ListAssetGroups') {
          return { data: { success: true, data: { Items: items } } }
        }
        if (requestAction === 'ListAssets') {
          return { data: { success: true, data: { Items: [], TotalCount: 0 } } }
        }
        return {
          data: { success: false, message: 'Original group unavailable' },
        }
      })
    render(
      <QueryClientProvider client={client}>
        <AssetBrowser project='default' scope={{ userId: 23 }} admin />
      </QueryClientProvider>
    )
    await screen.findByRole('option', { name: 'Avatars' })
    if (action === 'Add asset') {
      await user.click(screen.getByRole('button', { name: action }))
    } else {
      await user.click(screen.getByRole('button', { name: 'Group actions' }))
      await user.click(screen.getByRole('menuitem', { name: action }))
    }
    const dialog = screen.getByRole(
      action === 'Delete group' ? 'alertdialog' : 'dialog'
    )
    if (action !== 'Delete group') {
      await user.clear(within(dialog).getByLabelText('Name'))
      await user.type(within(dialog).getByLabelText('Name'), 'Draft avatar')
    }
    if (action === 'Add asset') {
      await user.type(
        within(dialog).getByLabelText('Asset URL'),
        'https://example.com/avatar.png'
      )
    }
    items = [items[1]]
    await act(() => client.invalidateQueries({ queryKey: ['assets'] }))
    await waitFor(() => expect(client.isFetching()).toBe(0))
    const submit = {
      Rename: 'Save',
      'Delete group': 'Delete',
      'Add asset': 'Add asset',
    }[action]
    await user.click(within(dialog).getByRole('button', { name: submit }))
    const requestAction = {
      Rename: 'UpdateAssetGroup',
      'Delete group': 'DeleteAssetGroup',
      'Add asset': 'CreateAsset',
    }[action]
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/api/assets/actions',
        expect.objectContaining({
          ProjectName: 'default',
          [action === 'Add asset' ? 'GroupId' : 'Id']: group.Id,
        }),
        expect.objectContaining({
          params: expect.objectContaining({
            Action: requestAction,
            user_id: 23,
          }),
        })
      )
    )
    expect(dialog).toBeVisible()
    if (action === 'Delete group') {
      expect(dialog).toHaveTextContent(
        'Delete Avatars and all assets in this group?'
      )
    } else {
      expect(within(dialog).getByLabelText('Name')).toHaveValue('Draft avatar')
    }
  }
)

test('asset pagination keeps the true total while limiting page navigation and resetting page size', async () => {
  const user = userEvent.setup()
  const post = vi
    .spyOn(api, 'post')
    .mockImplementation(async (_url, body, options) => {
      if (
        (options?.params as { Action?: string } | undefined)?.Action ===
        'ListAssetGroups'
      ) {
        return { data: { success: true, data: { Items: [group] } } }
      }
      const { PageNumber, PageSize } = body as {
        PageNumber: number
        PageSize: number
      }
      if (PageNumber * PageSize > 20_000) {
        return {
          data: { success: false, message: 'Pagination limit exceeded' },
        }
      }
      return {
        data: {
          success: true,
          data: { Items: [replicaAsset], TotalCount: 25_001 },
        },
      }
    })
  render(
    <QueryClientProvider client={client}>
      <AssetBrowser project='default' scope={{}} admin={false} />
    </QueryClientProvider>
  )
  await screen.findByText('Avatar')
  expect(screen.getByText('25,001')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Go to last page' }))
  await waitFor(() =>
    expect(post).toHaveBeenLastCalledWith(
      '/api/assets/actions',
      expect.objectContaining({ PageNumber: 1000, PageSize: 20 }),
      expect.anything()
    )
  )
  await screen.findByText('Avatar')
  expect(screen.getByRole('button', { name: 'Go to next page' })).toBeDisabled()
  await user.click(screen.getByRole('combobox', { name: 'Rows per page' }))
  await user.click(screen.getByRole('option', { name: '30' }))
  await waitFor(() =>
    expect(post).toHaveBeenLastCalledWith(
      '/api/assets/actions',
      expect.objectContaining({ PageNumber: 1, PageSize: 30 }),
      expect.anything()
    )
  )
  await screen.findByText('Avatar')
  expect(
    screen.getByText(
      'Only the first 19,980 assets can be browsed. Filter by name to narrow the results.'
    )
  ).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Go to last page' }))
  await waitFor(() =>
    expect(post).toHaveBeenLastCalledWith(
      '/api/assets/actions',
      expect.objectContaining({ PageNumber: 666, PageSize: 30 }),
      expect.anything()
    )
  )
  await screen.findByText('Avatar')
  expect(screen.getByRole('button', { name: 'Go to next page' })).toBeDisabled()
  expect(screen.getByText('25,001')).toBeVisible()
  expect(
    screen.queryByText('Pagination limit exceeded')
  ).not.toBeInTheDocument()
})

test('name filtering resets asset pagination and a shrinking result returns to a valid page', async () => {
  const user = userEvent.setup()
  let total = 61
  const post = vi
    .spyOn(api, 'post')
    .mockImplementation(async (_url, body, options) => {
      if (
        (options?.params as { Action?: string } | undefined)?.Action ===
        'ListAssetGroups'
      ) {
        return { data: { success: true, data: { Items: [group] } } }
      }
      const request = body as { PageNumber: number; Filter: { Name?: string } }
      const count = request.Filter.Name === 'missing' ? 0 : total
      return {
        data: {
          success: true,
          data: {
            Items:
              count > 0 && request.PageNumber <= Math.ceil(count / 20)
                ? [replicaAsset]
                : [],
            TotalCount: count,
          },
        },
      }
    })
  render(
    <QueryClientProvider client={client}>
      <AssetBrowser project='default' scope={{}} admin={false} />
    </QueryClientProvider>
  )
  await screen.findByText('Avatar')
  await user.click(screen.getByRole('button', { name: 'Go to last page' }))
  await waitFor(() =>
    expect(post).toHaveBeenLastCalledWith(
      '/api/assets/actions',
      expect.objectContaining({ PageNumber: 4 }),
      expect.anything()
    )
  )
  await screen.findByText('Avatar')
  await user.type(screen.getByPlaceholderText('Filter by name...'), 'Avatar')
  await waitFor(() =>
    expect(post).toHaveBeenLastCalledWith(
      '/api/assets/actions',
      expect.objectContaining({
        PageNumber: 1,
        Filter: expect.objectContaining({ Name: 'Avatar' }),
      }),
      expect.anything()
    )
  )
  await screen.findByText('Avatar')
  await user.click(screen.getByRole('button', { name: 'Go to last page' }))
  await waitFor(() =>
    expect(post).toHaveBeenLastCalledWith(
      '/api/assets/actions',
      expect.objectContaining({ PageNumber: 4 }),
      expect.anything()
    )
  )
  total = 21
  await act(() => client.invalidateQueries({ queryKey: ['assets'] }))
  await waitFor(() =>
    expect(post).toHaveBeenLastCalledWith(
      '/api/assets/actions',
      expect.objectContaining({ PageNumber: 2 }),
      expect.anything()
    )
  )
  await screen.findByText('Avatar')
  expect(screen.getByRole('button', { name: 'Go to next page' })).toBeDisabled()
  await user.clear(screen.getByPlaceholderText('Filter by name...'))
  await user.type(screen.getByPlaceholderText('Filter by name...'), 'missing')
  expect(await screen.findByText('No assets')).toBeVisible()
  expect(
    screen.getByRole('button', { name: 'Go to previous page' })
  ).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Go to next page' })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Reset' }))
  expect(await screen.findByText('Avatar')).toBeVisible()
  expect(screen.getByPlaceholderText('Filter by name...')).toHaveValue('')
  expect(post).toHaveBeenLastCalledWith(
    '/api/assets/actions',
    expect.objectContaining({
      PageNumber: 1,
      Filter: expect.objectContaining({ Name: '' }),
    }),
    expect.anything()
  )
})

test('group deletion warns that all assets and their URIs are removed before confirmation', async () => {
  const user = userEvent.setup()
  let deleted = false
  const post = vi
    .spyOn(api, 'post')
    .mockImplementation(async (_url, _body, options) => {
      const action = (options?.params as { Action?: string } | undefined)
        ?.Action
      if (action === 'DeleteAssetGroup') {
        deleted = true
        return { data: { success: true, data: {} } }
      }
      return {
        data: {
          success: true,
          data: {
            Items: action === 'ListAssetGroups' && !deleted ? [group] : [],
            TotalCount: 0,
          },
        },
      }
    })
  render(
    <QueryClientProvider client={client}>
      <AssetBrowser project='default' scope={{ userId: 23 }} admin />
    </QueryClientProvider>
  )
  await screen.findByRole('option', { name: 'Avatars' })
  await user.click(screen.getByRole('button', { name: 'Group actions' }))
  await user.click(screen.getByRole('menuitem', { name: 'Delete group' }))
  const dialog = screen.getByRole('alertdialog')
  expect(dialog).toHaveTextContent(
    'Delete Avatars and all assets in this group? Their asset URIs will no longer work.'
  )
  expect(deleted).toBe(false)
  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(deleted).toBe(false)
  await user.click(screen.getByRole('button', { name: 'Group actions' }))
  await user.click(screen.getByRole('menuitem', { name: 'Delete group' }))
  await user.click(
    within(screen.getByRole('alertdialog')).getByRole('button', {
      name: 'Delete',
    })
  )
  await waitFor(() => expect(deleted).toBe(true))
  expect(post).toHaveBeenCalledWith(
    '/api/assets/actions',
    { ProjectName: 'default', Id: group.Id },
    expect.objectContaining({
      params: expect.objectContaining({
        Action: 'DeleteAssetGroup',
        user_id: 23,
      }),
    })
  )
})

test.each(['Load more', 'Refresh'])(
  'failed group %s preserves the list and selection and retries the failed request',
  async (action) => {
    const user = userEvent.setup()
    let groupRequests = 0
    const groupRequestBodies: unknown[] = []
    vi.spyOn(api, 'post').mockImplementation(async (_url, body, options) => {
      if (
        (options?.params as { Action?: string } | undefined)?.Action ===
        'ListAssetGroups'
      ) {
        groupRequestBodies.push(body)
        groupRequests += 1
        if (groupRequests === 2) {
          return { data: { success: false, message: 'Groups unavailable' } }
        }
        return {
          data: {
            success: true,
            data: {
              Items: (body as { NextToken?: string }).NextToken
                ? [{ ...group, Id: 'group-two', Name: 'Products' }]
                : [group],
              NextToken: groupRequests === 1 ? 'next-page' : undefined,
            },
          },
        }
      }
      return {
        data: {
          success: true,
          data: {
            Items: [
              {
                Id: 'asset-one',
                Name: 'Avatar',
                GroupId: group.Id,
                ProjectName: 'default',
                Status: 'Active',
                AssetType: 'Image',
                URL: '',
              },
            ],
            TotalCount: 1,
          },
        },
      }
    })
    render(
      <QueryClientProvider client={client}>
        <AssetBrowser project='default' scope={{}} admin={false} />
      </QueryClientProvider>
    )
    expect(await screen.findByText('Avatar')).toBeVisible()
    await user.click(screen.getByRole('button', { name: action }))
    expect(await screen.findByText('Groups unavailable')).toBeVisible()
    expect(screen.getByLabelText('Asset group')).toHaveValue(group.Id)
    expect(screen.getByText('Avatar')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() =>
      expect(screen.queryByText('Groups unavailable')).not.toBeInTheDocument()
    )
    expect(groupRequests).toBe(3)
    expect(groupRequestBodies[2]).toEqual(groupRequestBodies[1])
    expect(screen.getByLabelText('Asset group')).toHaveValue(group.Id)
    if (action === 'Load more') {
      expect(
        screen.getByRole('option', { name: 'Products' })
      ).toBeInTheDocument()
    }
  }
)

test.each([false, true])(
  'all-user browsing disables mutations and gates replicas by channel read access (%s)',
  async (canReadChannel) => {
    const user = userEvent.setup()
    useAuthStore.getState().auth.setUser({
      id: 1,
      username: 'admin',
      role: ROLE.ADMIN,
      permissions: { admin_permissions: { channel: { read: canReadChannel } } },
    })
    const get = vi
      .spyOn(api, 'get')
      .mockResolvedValue({ data: { success: true, data: [] } })
    vi.spyOn(api, 'post').mockImplementation(async (_url, _body, options) => ({
      data: {
        success: true,
        data:
          (options?.params as { Action?: string } | undefined)?.Action ===
          'ListAssetGroups'
            ? { Items: [group] }
            : {
                Items: [
                  {
                    Id: 'asset-one',
                    Name: 'Avatar',
                    GroupId: group.Id,
                    ProjectName: 'default',
                    UserId: 23,
                    Status: 'Active',
                    AssetType: 'Image',
                    URL: '',
                  },
                ],
                TotalCount: 1,
              },
      },
    }))
    render(
      <QueryClientProvider client={client}>
        <AssetBrowser project='default' scope={{ allUsers: true }} admin />
      </QueryClientProvider>
    )
    await screen.findByRole('option', { name: 'Avatars (23)' })
    expect(screen.getByRole('button', { name: 'Add asset' })).toBeDisabled()
    expect(
      await screen.findByRole('button', { name: 'Delete Avatar' })
    ).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Group actions' }))
    expect(
      screen.getByRole('menuitem', { name: 'Create asset group' })
    ).toHaveAttribute('aria-disabled', 'true')
    expect(
      screen.getByRole('menuitem', { name: 'Delete group' })
    ).toHaveAttribute('aria-disabled', 'true')
    await user.keyboard('{Escape}')
    if (!canReadChannel) {
      expect(
        screen.queryByRole('button', { name: 'Channel replicas' })
      ).not.toBeInTheDocument()
      expect(get).not.toHaveBeenCalled()
      return
    }
    await user.click(screen.getByRole('button', { name: 'Channel replicas' }))
    await waitFor(() =>
      expect(get).toHaveBeenCalledWith(
        '/api/assets/asset-one/replicas',
        expect.objectContaining({ params: { user_id: 23 } })
      )
    )
  }
)

test('a disabled asset library exposes no creation or browsing requests', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({
    data: { success: true, data: { enabled: false } },
  })
  const post = vi.spyOn(api, 'post')
  render(
    <QueryClientProvider client={client}>
      <Assets />
    </QueryClientProvider>
  )
  expect(await screen.findByText('Asset library is disabled')).toBeVisible()
  expect(
    screen.queryByRole('button', { name: 'Create asset group' })
  ).not.toBeInTheDocument()
  expect(post).not.toHaveBeenCalled()
})

test.each([
  [ROLE.SUPER_ADMIN, {}, true, true],
  [ROLE.ADMIN, { read: true, sensitive_write: true }, true, false],
  [ROLE.ADMIN, { read: true, sensitive_write: false }, false, false],
  [ROLE.USER, {}, false, false],
])(
  'disabled library keeps only authorized settings accessible for role %s and permissions %j',
  async (role, channel, channelsVisible, storageVisible) => {
    useAuthStore.getState().auth.setUser({
      id: 1,
      username: 'viewer',
      role,
      permissions: { admin_permissions: { channel } },
    })
    vi.spyOn(api, 'get').mockResolvedValue({
      data: { success: true, data: { enabled: false } },
    })
    const post = vi.spyOn(api, 'post')
    await renderAssetsPage()
    expect(await screen.findByText('Asset library is disabled')).toBeVisible()
    expect(
      Boolean(screen.queryByRole('button', { name: 'Channel settings' }))
    ).toBe(channelsVisible)
    const storage = screen.queryByRole('button', { name: 'Storage settings' })
    expect(Boolean(storage)).toBe(storageVisible)
    expect(post).not.toHaveBeenCalled()
  }
)

test.each([false, true])(
  'root configures storage inside the asset page when enabled is %s',
  async (enabled) => {
    const user = userEvent.setup()
    useAuthStore.getState().auth.setUser({
      id: 1,
      username: 'root',
      role: ROLE.SUPER_ADMIN,
    })
    const storage = {
      enabled,
      endpoint: 'https://s3.example.com',
      region: 'cn-beijing',
      bucket: 'assets',
      access_key: 'access-id',
      force_path_style: false,
      revision: 2,
      has_secret: true,
    }
    const get = vi.spyOn(api, 'get').mockImplementation(async (url) => ({
      data: {
        success: true,
        data:
          url === '/api/option/asset_storage'
            ? storage
            : {
                enabled: storage.enabled,
                size_limits_mb: { image: 30, video: 200, audio: 15 },
              },
      },
    }))
    vi.spyOn(api, 'post').mockResolvedValue({
      data: { success: true, data: { Items: [], TotalCount: 0 } },
    })
    vi.spyOn(api, 'put').mockImplementation(async () => {
      storage.enabled = !enabled
      storage.revision++
      return { data: { success: true, data: { ...storage } } }
    })
    const router = await renderAssetsPage()
    if (enabled) {
      await screen.findByRole('button', { name: 'Create asset group' })
    } else {
      await screen.findByText('Asset library is disabled')
    }
    const trigger = await screen.findByRole('button', {
      name: 'Storage settings',
    })
    expect(get).not.toHaveBeenCalledWith(
      '/api/option/asset_storage',
      expect.anything()
    )
    await user.click(trigger)
    await screen.findByLabelText('Bucket')
    const dialog = screen.getByRole('dialog', { name: 'Storage settings' })
    await user.click(
      await within(dialog).findByRole('switch', {
        name: 'Enable asset library',
      })
    )
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(
        within(dialog).getByRole('button', { name: 'Save' })
      ).toBeDisabled()
    )
    await user.keyboard('{Escape}')
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    )
    expect(router.state.location.pathname).toBe('/asset-library')
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Storage settings' })
      ).toHaveFocus()
    )
    if (enabled) {
      expect(await screen.findByText('Asset library is disabled')).toBeVisible()
    } else {
      expect(
        await screen.findByRole('button', { name: 'Create asset group' })
      ).toBeVisible()
    }
    expect(
      get.mock.calls.every(
        ([url]) =>
          String(url).startsWith('/api/assets/') ||
          url === '/api/option/asset_storage'
      )
    ).toBe(true)
  }
)

test('draft ownership changes do not change the upload target until applied', async () => {
  const user = userEvent.setup()
  useAuthStore
    .getState()
    .auth.setUser({ id: 1, username: 'admin', role: ROLE.ADMIN })
  vi.spyOn(api, 'get').mockResolvedValue({
    data: {
      success: true,
      data: {
        enabled: true,
        size_limits_mb: { image: 30, video: 200, audio: 15 },
      },
    },
  })
  const post = vi
    .spyOn(api, 'post')
    .mockImplementation(async (_url, body, options) => {
      const action = (options?.params as { Action?: string } | undefined)
        ?.Action
      if (action === 'ListAssetGroups') {
        return {
          data: {
            success: true,
            data: {
              Items: [
                {
                  ...group,
                  ProjectName: (body as { ProjectName: string }).ProjectName,
                },
              ],
            },
          },
        }
      }
      return {
        data: {
          success: true,
          data: { Items: [], TotalCount: 0, Id: 'asset-one' },
        },
      }
    })
  await renderAssetsPage()
  await screen.findByRole('option', { name: 'Avatars' })
  await user.selectOptions(screen.getByLabelText('Owner'), 'user')
  await user.type(screen.getByLabelText('User ID'), '23')
  await user.clear(screen.getByLabelText('Project name'))
  await user.type(screen.getByLabelText('Project name'), 'studio')
  await user.click(screen.getByRole('button', { name: 'Add asset' }))
  const dialog = screen.getByRole('dialog')
  await user.type(within(dialog).getByLabelText('Name'), 'Avatar')
  await user.type(
    within(dialog).getByLabelText('Asset URL'),
    'https://example.com/avatar.png'
  )
  await user.click(within(dialog).getByRole('button', { name: 'Add asset' }))
  await waitFor(() =>
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  )
  expect(post).toHaveBeenCalledWith(
    '/api/assets/actions',
    expect.objectContaining({ ProjectName: 'default', Name: 'Avatar' }),
    expect.objectContaining({
      params: expect.objectContaining({
        Action: 'CreateAsset',
        user_id: undefined,
      }),
    })
  )
  await user.click(screen.getByRole('button', { name: 'Apply' }))
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith(
      '/api/assets/actions',
      expect.objectContaining({ ProjectName: 'studio' }),
      expect.objectContaining({
        params: expect.objectContaining({
          Action: 'ListAssetGroups',
          user_id: 23,
        }),
      })
    )
  )
})

test('group actions are available from one menu and an empty library offers group creation', async () => {
  const user = userEvent.setup()
  vi.spyOn(api, 'post').mockResolvedValue({
    data: { success: true, data: { Items: [] } },
  })
  render(
    <QueryClientProvider client={client}>
      <AssetBrowser project='default' scope={{}} admin={false} />
    </QueryClientProvider>
  )
  expect(
    await screen.findByRole('button', { name: 'Create asset group' })
  ).toBeVisible()
  expect(screen.getByRole('button', { name: 'Add asset' })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Group actions' }))
  expect(
    screen.getByRole('menuitem', { name: 'Create asset group' })
  ).toBeEnabled()
  expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveAttribute(
    'aria-disabled',
    'true'
  )
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('button', { name: 'Create asset group' }))
  expect(
    await screen.findByRole('dialog', { name: 'Create asset group' })
  ).toBeVisible()
})

test('a failed list refresh keeps existing assets and pagination available', async () => {
  const user = userEvent.setup()
  let failList = false
  vi.spyOn(api, 'post').mockImplementation(async (_url, _body, options) => {
    if (
      (options?.params as { Action?: string } | undefined)?.Action ===
      'ListAssetGroups'
    ) {
      return { data: { success: true, data: { Items: [group] } } }
    }
    if (failList) {
      return { data: { success: false, message: 'Assets unavailable' } }
    }
    return {
      data: {
        success: true,
        data: {
          Items: [
            {
              Id: 'asset-one',
              Name: 'Avatar',
              ProjectName: 'default',
              GroupId: group.Id,
              Status: 'Active',
              AssetType: 'Image',
              URL: '',
            },
          ],
          TotalCount: 21,
        },
      },
    }
  })
  render(
    <QueryClientProvider client={client}>
      <AssetBrowser project='default' scope={{}} admin={false} />
    </QueryClientProvider>
  )
  expect(await screen.findByText('Avatar')).toBeVisible()
  failList = true
  await user.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Assets unavailable'
  )
  expect(screen.getByText('Avatar')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Go to next page' })).toBeEnabled()
  failList = false
  await user.click(screen.getByRole('button', { name: 'Refresh' }))
  await waitFor(() =>
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  )
})

test('switching library types isolates group filters, asset queries and mutations', async () => {
  const user = userEvent.setup()
  const human = {
    ...group,
    Id: 'group-person',
    Name: 'Person',
    GroupType: 'LivenessFace',
    Status: 'active',
  }
  const post = vi
    .spyOn(api, 'post')
    .mockImplementation(async (_url, body, options) => {
      const action = (options?.params as { Action?: string })?.Action
      const filter = (body as { Filter?: { GroupType?: string } })?.Filter
      return {
        data: {
          success: true,
          data: {
            Items:
              action === 'ListAssetGroups'
                ? [filter?.GroupType === 'LivenessFace' ? human : group]
                : [
                    {
                      ...replicaAsset,
                      GroupId:
                        filter?.GroupType === 'LivenessFace'
                          ? human.Id
                          : group.Id,
                    },
                  ],
            TotalCount: 1,
          },
        },
      }
    })
  render(
    <QueryClientProvider client={client}>
      <AssetBrowser project='studio' scope={{ userId: 23 }} admin />
    </QueryClientProvider>
  )
  await screen.findByRole('option', { name: 'Avatars' })
  const types = screen.getByRole('tablist', { name: 'Library type' })
  expect(within(types).getByRole('tab', { name: 'Virtual' })).toHaveAttribute(
    'aria-selected',
    'true'
  )
  expect(
    screen.queryByRole('combobox', { name: 'Library type' })
  ).not.toBeInTheDocument()
  const selectedRow = await screen.findByRole('row', { name: /Avatar/ })
  await user.click(within(selectedRow).getByRole('checkbox'))
  expect(within(selectedRow).getByRole('checkbox')).toBeChecked()
  await user.click(within(types).getByRole('tab', { name: 'Virtual' }))
  await user.keyboard('{ArrowRight}{Enter}')
  expect(
    within(types).getByRole('tab', { name: 'Real people' })
  ).toHaveAttribute('aria-selected', 'true')
  await screen.findByRole('option', { name: 'Person' })
  expect(
    within(await screen.findByRole('row', { name: /Avatar/ })).getByRole(
      'checkbox'
    )
  ).not.toBeChecked()
  expect(screen.getByLabelText('Asset group')).toHaveValue('group-person')
  expect(
    screen.queryByRole('option', { name: 'Avatars' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: 'Verify a person' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: 'Verification records' })
  ).not.toBeInTheDocument()
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith(
      '/api/assets/actions',
      expect.objectContaining({
        Filter: {
          GroupType: 'LivenessFace',
          GroupIds: ['group-person'],
          Name: '',
        },
      }),
      expect.objectContaining({
        params: expect.objectContaining({ Action: 'ListAssets', user_id: 23 }),
      })
    )
  )
  await user.type(screen.getByPlaceholderText('Filter by name...'), 'Portrait')
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith(
      '/api/assets/actions',
      expect.objectContaining({
        PageNumber: 1,
        Filter: {
          GroupType: 'LivenessFace',
          GroupIds: ['group-person'],
          Name: 'Portrait',
        },
      }),
      expect.objectContaining({
        params: expect.objectContaining({ Action: 'ListAssets', user_id: 23 }),
      })
    )
  )
  await user.click(screen.getByRole('button', { name: 'Group actions' }))
  expect(
    screen.getByRole('menuitem', { name: 'Verify a person' })
  ).toBeEnabled()
  expect(
    screen.queryByRole('menuitem', { name: 'Create asset group' })
  ).not.toBeInTheDocument()
  await user.keyboard('{Escape}')
  await user.click(screen.getByRole('tab', { name: 'Virtual' }))
  expect(await screen.findByRole('option', { name: 'Avatars' })).toBeVisible()
  expect(screen.getByLabelText('Asset group')).toHaveValue(group.Id)
  expect(screen.getByPlaceholderText('Filter by name...')).toHaveValue('')
  expect(
    within(await screen.findByRole('row', { name: /Avatar/ })).getByRole(
      'checkbox'
    )
  ).not.toBeChecked()
})

test.each([true, false])(
  'verification creation with randomUUID available: %s retries the same request key and exposes only the secured H5 link',
  async (hasRandomUUID) => {
    if (!hasRandomUUID) {
      vi.stubGlobal('crypto', {
        getRandomValues: globalThis.crypto.getRandomValues.bind(
          globalThis.crypto
        ),
      })
    }
    const user = userEvent.setup()
    vi.mocked(api.get).mockResolvedValue({
      data: { success: true, data: [{ Id: 7, Name: 'Portrait channel' }] },
    })
    const post = vi
      .spyOn(api, 'post')
      .mockRejectedValueOnce(new Error('Connection interrupted'))
      .mockResolvedValue({
        data: {
          success: true,
          data: {
            ...validationRecord(),
            BytedToken: 'validation-na-one',
            Name: 'Alice',
            Status: 'pending',
            ChannelId: 7,
            ExpiresAt: Date.now() / 1000 + 1800,
            H5Link: 'https://verify.example/face?token=upstream-private',
            CallbackURL:
              'https://gateway.example/api/assets/validation/callback/private',
          },
        },
      })
    const persist = vi.spyOn(localStorage, 'setItem')
    render(
      <QueryClientProvider client={client}>
        <AssetValidationDialog
          project='studio'
          scope={{ userId: 23 }}
          onClose={vi.fn()}
          onCreated={vi.fn()}
        />
      </QueryClientProvider>
    )
    await user.type(screen.getByLabelText('Name'), 'Alice')
    await user.click(screen.getByRole('button', { name: 'Start verification' }))
    expect(await screen.findByText('Connection interrupted')).toBeVisible()
    expect(screen.getByLabelText('Name')).toHaveValue('Alice')
    await user.click(screen.getByRole('button', { name: 'Start verification' }))
    const link = await screen.findByRole('button', {
      name: 'Open verification',
    })
    expect(link).toHaveAttribute(
      'href',
      'https://verify.example/face?token=upstream-private&lng=en'
    )
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer')
    expect(
      screen.getByRole('button', { name: 'Copy verification link' })
    ).toBeVisible()
    expect(post.mock.calls[0][1]).toEqual(post.mock.calls[1][1])
    expect(post.mock.calls[1][1]).toEqual({
      ProjectName: 'studio',
      Name: 'Alice',
      IdempotencyKey: expect.stringMatching(/^[A-Za-z0-9_-]{8,128}$/),
    })
    expect(post.mock.calls[1][2]).toEqual(
      expect.objectContaining({
        params: expect.objectContaining({
          Action: 'CreateVisualValidateSession',
          user_id: 23,
        }),
      })
    )
    expect(persist).not.toHaveBeenCalled()
  }
)

test('a saved verification resumes through a write action and selects its created group', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  const created = vi.fn()
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        SessionId: 'validation-na-one',
        Name: 'Alice',
        Status: 'pending',
        CanPoll: true,
        ChannelId: 7,
        ExpiresAt: Date.now() / 1000 + 1800,
      },
    },
  })
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          BytedToken: 'validation-na-one',
          Name: 'Alice',
          Status: 'pending',
          CanPoll: true,
          ChannelId: 7,
          ExpiresAt: Date.now() / 1000 + 1800,
          H5Link: 'https://verify.example/face',
        },
      },
    })
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          BytedToken: 'validation-na-one',
          Name: 'Alice',
          Status: 'created',
          GroupId: 'group-na-person',
        },
      },
    })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        initialSession={validationRecord()}
        project='studio'
        scope={{ userId: 23 }}
        onClose={vi.fn()}
        onCreated={created}
      />
    </QueryClientProvider>
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  const resume = screen.getByRole('button', {
    name: 'Continue verification for Alice',
  })
  expect(post).not.toHaveBeenCalled()
  expect(
    screen.queryByRole('button', { name: 'Open verification' })
  ).not.toBeInTheDocument()
  fireEvent.click(resume)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(
    screen.getByRole('button', { name: 'Open verification' })
  ).toBeVisible()
  expect(api.get).toHaveBeenCalledWith(
    '/api/assets/validation/records/validation-na-one',
    expect.objectContaining({ params: { project_name: 'studio', user_id: 23 } })
  )
  expect(post).toHaveBeenCalledWith(
    '/api/assets/actions',
    { ProjectName: 'studio', BytedToken: 'validation-na-one' },
    expect.objectContaining({
      params: expect.objectContaining({
        Action: 'GetVisualValidateResult',
        user_id: 23,
      }),
    })
  )
  expect(
    screen.getByRole('button', { name: 'Check verification' })
  ).toBeDisabled()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000)
  })
  expect(created).toHaveBeenCalledWith('group-na-person')
  expect(
    screen.queryByRole('button', { name: 'Open verification' })
  ).not.toBeInTheDocument()
})

test.each([
  { Status: 'expired', ExpiresAt: 1, H5Link: 'https://verify.example/expired' },
  { Status: 'pending', ExpiresAt: 1, H5Link: 'https://verify.example/expired' },
  { Status: 'pending', ExpiresAt: 9999999999, H5Link: 'javascript:alert(1)' },
])(
  'expired or unsafe verification links are never offered (%j)',
  async (result) => {
    const user = userEvent.setup()
    vi.mocked(api.get).mockResolvedValue({
      data: {
        success: true,
        data: validationRecord(),
      },
    })
    vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          ...result,
          BytedToken: 'validation-na-one',
          Name: 'Alice',
        },
      },
    })
    render(
      <QueryClientProvider client={client}>
        <AssetValidationDialog
          initialSession={validationRecord()}
          project='default'
          scope={{}}
          onClose={vi.fn()}
          onCreated={vi.fn()}
        />
      </QueryClientProvider>
    )
    await user.click(
      await screen.findByRole('button', {
        name: 'Continue verification for Alice',
      })
    )
    expect(
      await screen.findByRole('button', { name: 'Check verification' })
    ).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Open verification' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Copy verification link' })
    ).not.toBeInTheDocument()
  }
)

test.each([
  ['zhCN', 'zh'],
  ['zhTW', 'zh-Hant'],
  ['zh-Hant', 'zh-Hant'],
  ['en', 'en'],
  ['fr', 'en'],
  ['ru', 'en'],
  ['ja', 'en'],
  ['vi', 'en'],
  ['invalid_language', 'en'],
])(
  'verification language %s maps to provider language %s',
  (language, expected) => {
    expect(
      assetValidationH5Link(
        'https://verify.example/face?token=preserved&lng=zh',
        language
      )
    ).toBe(`https://verify.example/face?token=preserved&lng=${expected}`)
  }
)

test.each([
  { status: 'delete_pending', cancel: false, retry: false },
  { status: 'delete_unknown', cancel: false, retry: true },
  { status: 'delete_blocked', cancel: true, retry: true },
])(
  'human group $status freezes writes and exposes only valid recovery actions',
  async ({ status, cancel, retry }) => {
    const user = userEvent.setup()
    const human = {
      ...group,
      GroupType: 'LivenessFace',
      Status: status,
      Error: {
        Code: 'UpstreamDenied',
        Message: 'Provider authorization is active',
      },
    }
    vi.spyOn(api, 'post').mockImplementation(async (_url, _body, options) => ({
      data: {
        success: true,
        data: {
          Items:
            (options?.params as { Action?: string })?.Action ===
            'ListAssetGroups'
              ? [human]
              : [replicaAsset],
          TotalCount: 1,
        },
      },
    }))
    render(
      <QueryClientProvider client={client}>
        <AssetBrowser project='default' scope={{}} admin={false} />
      </QueryClientProvider>
    )
    await user.click(screen.getByRole('tab', { name: 'Real people' }))
    expect(
      await screen.findByText(
        'UpstreamDenied: Provider authorization is active'
      )
    ).toBeVisible()
    expect(screen.getByRole('button', { name: 'Add asset' })).toBeDisabled()
    expect(
      await screen.findByRole('button', { name: 'Delete Avatar' })
    ).toBeDisabled()
    expect(
      screen.queryByRole('button', { name: 'Copy asset URI' })
    ).not.toBeInTheDocument()
    expect(
      Boolean(screen.queryByRole('button', { name: 'Cancel deletion' }))
    ).toBe(cancel)
    expect(
      Boolean(screen.queryByRole('button', { name: 'Retry deletion' }))
    ).toBe(retry)
    await user.click(screen.getByRole('button', { name: 'Group actions' }))
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveAttribute(
      'aria-disabled',
      'true'
    )
    expect(
      screen.getByRole('menuitem', { name: 'Delete group' })
    ).toHaveAttribute('aria-disabled', 'true')
  }
)

test('accepted human deletion stays visible as pending and does not report completion', async () => {
  const user = userEvent.setup()
  const success = vi.spyOn(toast, 'success')
  let status = 'active'
  vi.spyOn(api, 'post').mockImplementation(async (_url, _body, options) => {
    const action = (options?.params as { Action?: string })?.Action
    if (action === 'DeleteAssetGroup') {
      status = 'delete_pending'
      return {
        status: 202,
        data: { success: true, data: { Id: group.Id, Status: status } },
      }
    }
    return {
      data: {
        success: true,
        data: {
          Items:
            action === 'ListAssetGroups'
              ? [{ ...group, GroupType: 'LivenessFace', Status: status }]
              : [],
          TotalCount: 0,
        },
      },
    }
  })
  render(
    <QueryClientProvider client={client}>
      <AssetBrowser project='default' scope={{}} admin={false} />
    </QueryClientProvider>
  )
  await user.click(screen.getByRole('tab', { name: 'Real people' }))
  await screen.findByRole('option', { name: 'Avatars' })
  await user.click(screen.getByRole('button', { name: 'Group actions' }))
  await user.click(screen.getByRole('menuitem', { name: 'Delete group' }))
  await user.click(
    within(screen.getByRole('alertdialog')).getByRole('button', {
      name: 'Delete',
    })
  )
  expect(await screen.findByText('Deletion pending')).toBeVisible()
  expect(screen.getByLabelText('Asset group')).toHaveValue(group.Id)
  expect(screen.getByRole('button', { name: 'Add asset' })).toBeDisabled()
  expect(success).toHaveBeenCalledWith('Group deletion requested')
  expect(success).not.toHaveBeenCalledWith('Deleted successfully')
})

test.each([
  {
    name: 'network interruption',
    status: undefined,
    retryAfter: undefined,
    delay: 10_000,
  },
  { name: '429 with seconds', status: 429, retryAfter: '30', delay: 30_000 },
  {
    name: '429 with HTTP date',
    status: 429,
    retryAfter: 'Sun, 01 Nov 2026 12:00:40 GMT',
    delay: 30_000,
  },
])(
  'verification polling recovers after $name without restarting verification',
  async (failure) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
    const created = vi.fn()
    const success = vi
      .spyOn(toast, 'success')
      .mockImplementation(() => 'verified')
    vi.mocked(api.get).mockResolvedValue({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          SessionId: 'validation-na-one',
          Name: 'Alice',
          Status: 'pending',
          CanPoll: true,
          ExpiresAt: Date.now() / 1000 + 1800,
        },
      },
    })
    const error = Object.assign(
      new Error('Verification temporarily unavailable'),
      {
        response: failure.status
          ? {
              status: failure.status,
              headers: { 'retry-after': failure.retryAfter },
            }
          : undefined,
      }
    )
    const post = vi
      .spyOn(api, 'post')
      .mockResolvedValueOnce({
        data: {
          success: true,
          data: {
            ...validationRecord(),
            BytedToken: 'validation-na-one',
            Name: 'Alice',
            Status: 'pending',
            CanPoll: true,
            ExpiresAt: Date.now() / 1000 + 1800,
            H5Link: 'https://verify.example/face',
          },
        },
      })
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({
        data: {
          success: true,
          data: {
            ...validationRecord(),
            BytedToken: 'validation-na-one',
            Name: 'Alice',
            Status: 'created',
            CanPoll: false,
            GroupId: 'group-na-person',
          },
        },
      })
    render(
      <QueryClientProvider client={client}>
        <AssetValidationDialog
          initialSession={validationRecord()}
          project='default'
          scope={{}}
          onClose={vi.fn()}
          onCreated={created}
        />
      </QueryClientProvider>
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    fireEvent.click(
      screen.getByRole('button', { name: 'Continue verification for Alice' })
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(post).toHaveBeenCalledTimes(2)
    expect(
      screen.getByRole('button', { name: 'Check verification' })
    ).toBeDisabled()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(failure.delay - 1)
    })
    expect(created).not.toHaveBeenCalled()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(created).toHaveBeenCalledExactlyOnceWith('group-na-person')
    expect(success).toHaveBeenCalledExactlyOnceWith(
      'Verification completed. The person group is ready.'
    )
    expect(
      post.mock.calls.every(
        ([, , config]) =>
          (config?.params as { Action?: string } | undefined)?.Action ===
          'GetVisualValidateResult'
      )
    ).toBe(true)
  }
)

test('continuing a saved verification retains its target when the first check is throttled', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  const created = vi.fn()
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        SessionId: 'validation-na-one',
        Name: 'Alice',
        Status: 'pending',
        CanPoll: true,
        ExpiresAt: Date.now() / 1000 + 1800,
      },
    },
  })
  const post = vi
    .spyOn(api, 'post')
    .mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status code 429'), {
        response: { status: 429, headers: { 'retry-after': '30' } },
      })
    )
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          BytedToken: 'validation-na-one',
          Name: 'Alice',
          Status: 'created',
          CanPoll: false,
          GroupId: 'group-na-person',
        },
      },
    })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        initialSession={validationRecord()}
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={created}
      />
    </QueryClientProvider>
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  fireEvent.click(
    screen.getByRole('button', { name: 'Continue verification for Alice' })
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(
    screen.getByRole('button', { name: 'Check verification' })
  ).toBeDisabled()
  expect(
    screen.queryByRole('button', { name: 'Start verification' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByText('Request failed with status code 429')
  ).not.toBeInTheDocument()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000)
  })
  expect(created).toHaveBeenCalledExactlyOnceWith('group-na-person')
  expect(post.mock.calls[1][1]).toEqual({
    ProjectName: 'default',
    BytedToken: 'validation-na-one',
  })
})

test('a recoverable binding continues after H5 expiry and respects the server retry time', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  const created = vi.fn()
  const pending = {
    Name: 'Alice',
    Status: 'unknown',
    BindingPending: true,
    CanPoll: true,
    ExpiresAt: Date.now() / 1000 - 60,
    Error: {
      Code: 'UpstreamHTTP503',
      Message: 'Group information is temporarily unavailable',
    },
  }
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        ...pending,
        SessionId: 'validation-na-one',
      },
    },
  })
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          ...pending,
          BytedToken: 'validation-na-one',
          NextPollAt: Date.now() / 1000 + 60,
        },
      },
    })
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          BytedToken: 'validation-na-one',
          Name: 'Alice',
          Status: 'created',
          CanPoll: false,
          GroupId: 'group-na-person',
        },
      },
    })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        initialSession={validationRecord()}
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={created}
      />
    </QueryClientProvider>
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  fireEvent.click(
    screen.getByRole('button', { name: 'Continue verification for Alice' })
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(
    screen.queryByRole('button', { name: 'Open verification' })
  ).not.toBeInTheDocument()
  expect(
    screen.getByText(/Group information is temporarily unavailable/)
  ).toBeVisible()
  expect(
    screen.getByRole('button', { name: 'Check verification' })
  ).toBeDisabled()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(59_999)
  })
  expect(post).toHaveBeenCalledTimes(1)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1)
  })
  expect(created).toHaveBeenCalledExactlyOnceWith('group-na-person')
})

test('cancelling a blocked human deletion uses its owner and unfreezes the group after success', async () => {
  const user = userEvent.setup()
  let status = 'delete_blocked'
  const post = vi
    .spyOn(api, 'post')
    .mockImplementation(async (_url, _body, options) => {
      const action = (options?.params as { Action?: string })?.Action
      if (action === 'CancelAssetGroupDeletion') {
        status = 'active'
        return { data: { success: true, data: {} } }
      }
      return {
        data: {
          success: true,
          data: {
            Items:
              action === 'ListAssetGroups'
                ? [{ ...group, GroupType: 'LivenessFace', Status: status }]
                : [],
            TotalCount: 0,
          },
        },
      }
    })
  render(
    <QueryClientProvider client={client}>
      <AssetBrowser project='default' scope={{ userId: 23 }} admin />
    </QueryClientProvider>
  )
  await user.click(screen.getByRole('tab', { name: 'Real people' }))
  await user.click(
    await screen.findByRole('button', { name: 'Cancel deletion' })
  )
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Add asset' })).toBeEnabled()
  )
  expect(post).toHaveBeenCalledWith(
    '/api/assets/actions',
    { ProjectName: 'default', Id: group.Id },
    expect.objectContaining({
      params: expect.objectContaining({
        Action: 'CancelAssetGroupDeletion',
        user_id: 23,
      }),
    })
  )
})

test.each(['removed', 'delete_pending'] as const)(
  'an open upload closes when its original group becomes %s and never moves to another person',
  async (change) => {
    const user = userEvent.setup()
    let changed = false
    vi.spyOn(api, 'post').mockImplementation(async (_url, _body, options) => {
      const action = (options?.params as { Action?: string })?.Action
      const original: AssetGroup = { ...group, GroupType: 'LivenessFace' }
      const next = { ...original, Id: 'group-next', Name: 'Another person' }
      let items = [original, next]
      if (changed) {
        items =
          change === 'removed'
            ? [next]
            : [{ ...original, Status: 'delete_pending' }, next]
      }
      return {
        data: {
          success: true,
          data: {
            Items: action === 'ListAssetGroups' ? items : [],
            TotalCount: 0,
          },
        },
      }
    })
    render(
      <QueryClientProvider client={client}>
        <AssetBrowser project='default' scope={{}} admin={false} />
      </QueryClientProvider>
    )
    await user.click(screen.getByRole('tab', { name: 'Real people' }))
    await screen.findByRole('option', { name: 'Avatars' })
    await user.click(screen.getByRole('button', { name: 'Add asset' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    changed = true
    await act(() => client.invalidateQueries({ queryKey: ['assets'] }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    )
    changed = false
    await act(() => client.invalidateQueries({ queryKey: ['assets'] }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  }
)

test('background group refresh never retargets an open delete confirmation', async () => {
  const user = userEvent.setup()
  let removedFromList = false
  const post = vi
    .spyOn(api, 'post')
    .mockImplementation(async (_url, _body, options) => {
      const action = (options?.params as { Action?: string })?.Action
      if (action === 'DeleteAssetGroup') {
        return {
          data: { success: false, message: 'Original group unavailable' },
        }
      }
      const next = {
        ...group,
        Id: 'group-next',
        Name: 'Another person',
        GroupType: 'LivenessFace',
      }
      const items = removedFromList
        ? [next]
        : [{ ...group, GroupType: 'LivenessFace' }, next]
      return {
        data: {
          success: true,
          data: {
            Items: action === 'ListAssetGroups' ? items : [],
            TotalCount: 0,
          },
        },
      }
    })
  render(
    <QueryClientProvider client={client}>
      <AssetBrowser project='default' scope={{}} admin={false} />
    </QueryClientProvider>
  )
  await user.click(screen.getByRole('tab', { name: 'Real people' }))
  await screen.findByRole('option', { name: 'Avatars' })
  await user.click(screen.getByRole('button', { name: 'Group actions' }))
  await user.click(screen.getByRole('menuitem', { name: 'Delete group' }))
  removedFromList = true
  await act(() => client.invalidateQueries({ queryKey: ['assets'] }))
  const dialog = screen.getByRole('alertdialog')
  expect(dialog).toHaveTextContent(
    'Delete Avatars and all assets in this group?'
  )
  await user.click(within(dialog).getByRole('button', { name: 'Delete' }))
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'Original group unavailable'
  )
  expect(post).toHaveBeenCalledWith(
    '/api/assets/actions',
    { ProjectName: 'default', Id: 'group-one' },
    expect.objectContaining({
      params: expect.objectContaining({ Action: 'DeleteAssetGroup' }),
    })
  )
})

test('a verification link disappears at its deadline while a result check is still pending', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        SessionId: 'validation-na-one',
        Name: 'Alice',
        Status: 'pending',
        CanPoll: true,
        ExpiresAt: Date.now() / 1000 + 15,
      },
    },
  })
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          BytedToken: 'validation-na-one',
          Name: 'Alice',
          Status: 'pending',
          CanPoll: true,
          ExpiresAt: Date.now() / 1000 + 15,
          H5Link: 'https://verify.example/face',
        },
      },
    })
    .mockImplementationOnce(() => new Promise(() => undefined))
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        initialSession={validationRecord()}
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  fireEvent.click(
    screen.getByRole('button', { name: 'Continue verification for Alice' })
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(
    screen.getByRole('button', { name: 'Open verification' })
  ).toBeVisible()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000)
  })
  expect(post).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('button', { name: 'Checking...' })).toBeDisabled()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000)
  })
  expect(
    screen.queryByRole('button', { name: 'Open verification' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: 'Copy verification link' })
  ).not.toBeInTheDocument()
})

test('a revoked verification authorization stops polling and removes the H5 link', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        SessionId: 'validation-na-one',
        Name: 'Alice',
        Status: 'pending',
        CanPoll: true,
        ExpiresAt: Date.now() / 1000 + 1800,
      },
    },
  })
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          BytedToken: 'validation-na-one',
          Name: 'Alice',
          Status: 'pending',
          CanPoll: true,
          ExpiresAt: Date.now() / 1000 + 1800,
          H5Link: 'https://verify.example/face',
        },
      },
    })
    .mockRejectedValueOnce(
      Object.assign(new Error('Permission revoked'), {
        response: { status: 403 },
      })
    )
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        initialSession={validationRecord()}
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  fireEvent.click(
    screen.getByRole('button', { name: 'Continue verification for Alice' })
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000)
  })
  expect(screen.getByRole('alert')).toHaveTextContent('Permission revoked')
  expect(
    screen.queryByRole('button', { name: 'Open verification' })
  ).not.toBeInTheDocument()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(post).toHaveBeenCalledTimes(2)
  expect(
    screen.getByRole('button', { name: 'Check verification' })
  ).toBeDisabled()
})

test('an uncertain upstream check keeps its diagnosis and can later complete', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  const created = vi.fn()
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        SessionId: 'validation-na-one',
        Name: 'Alice',
        Status: 'pending',
        CanPoll: true,
        ExpiresAt: Date.now() / 1000 + 1800,
      },
    },
  })
  vi.spyOn(api, 'post')
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          BytedToken: 'validation-na-one',
          Name: 'Alice',
          Status: 'pending',
          CanPoll: true,
          ExpiresAt: Date.now() / 1000 + 1800,
          NextPollAt: Date.now() / 1000 + 20,
          H5Link: 'https://verify.example/face',
          Error: {
            Code: 'InvalidParameter',
            Message: 'liveness verification failed',
          },
        },
      },
    })
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          BytedToken: 'validation-na-one',
          Name: 'Alice',
          Status: 'created',
          CanPoll: false,
          GroupId: 'group-na-person',
        },
      },
    })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        initialSession={validationRecord()}
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={created}
      />
    </QueryClientProvider>
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  fireEvent.click(
    screen.getByRole('button', { name: 'Continue verification for Alice' })
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(
    screen.getByText('Last check: liveness verification failed')
  ).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20_000)
  })
  expect(created).toHaveBeenCalledExactlyOnceWith('group-na-person')
})

test('an uncertain creation without recovery credentials is never polled or recreated automatically', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  const unknown = {
    Name: 'Alice',
    Status: 'unknown',
    CanPoll: false,
    CanContinue: false,
    NeedsReview: true,
    ExpiresAt: Date.now() / 1000 + 1800,
    Error: {
      Code: 'UpstreamResultUnknown',
      Message: 'The upstream result could not be confirmed',
    },
  }
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        ...unknown,
        SessionId: 'validation-na-one',
      },
    },
  })
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        ...unknown,
        BytedToken: 'validation-na-one',
      },
    },
  })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        initialSession={validationRecord()}
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(
    screen.queryByRole('button', { name: 'Continue verification for Alice' })
  ).not.toBeInTheDocument()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10 * 60_000)
  })
  expect(post).not.toHaveBeenCalled()
  expect(
    screen.queryByRole('button', { name: 'Check verification' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: 'Open verification' })
  ).not.toBeInTheDocument()
})

test('binding checks pause after ten minutes and manual recovery keeps the same session', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  const pending = {
    Name: 'Alice',
    Status: 'unknown',
    BindingPending: true,
    CanPoll: true,
    ExpiresAt: Date.now() / 1000 - 60,
    Error: { Code: 'UpstreamHTTP503', Message: 'Temporarily unavailable' },
  }
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        ...pending,
        SessionId: 'validation-na-one',
      },
    },
  })
  const post = vi.spyOn(api, 'post').mockImplementation(async () => ({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        ...pending,
        BytedToken: 'validation-na-one',
        NextPollAt: Date.now() / 1000 + 60,
      },
    },
  }))
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        initialSession={validationRecord()}
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  fireEvent.click(
    screen.getByRole('button', { name: 'Continue verification for Alice' })
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  for (let minute = 0; minute < 10; minute++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
  }
  expect(
    screen.getByText(
      'Automatic checks paused. You can check this verification again.'
    )
  ).toBeVisible()
  const attempts = post.mock.calls.length
  expect(attempts).toBe(10)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(post).toHaveBeenCalledTimes(attempts)
  fireEvent.click(screen.getByRole('button', { name: 'Check verification' }))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(post).toHaveBeenCalledTimes(attempts + 1)
  expect(post.mock.calls.at(-1)?.[1]).toEqual({
    ProjectName: 'default',
    BytedToken: 'validation-na-one',
  })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(post).toHaveBeenCalledTimes(attempts + 2)
})

test('a throttled creation waits before a manual retry and preserves its request key', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  vi.mocked(api.get).mockResolvedValue({
    data: { success: true, data: [{ Id: 7, Name: 'Portrait channel' }] },
  })
  const post = vi
    .spyOn(api, 'post')
    .mockRejectedValueOnce(
      Object.assign(new Error('Request failed with status code 429'), {
        response: { status: 429, headers: { 'retry-after': '30' } },
      })
    )
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          BytedToken: 'validation-na-one',
          Name: 'Alice',
          Status: 'pending',
          CanPoll: true,
          ExpiresAt: Date.now() / 1000 + 1800,
          H5Link: 'https://verify.example/face',
        },
      },
    })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  fireEvent.change(screen.getByLabelText('Name'), {
    target: { value: 'Alice' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Start verification' }))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(
    screen.getByRole('button', { name: 'Start verification' })
  ).toBeDisabled()
  expect(
    screen.getByText('Too many requests. Please wait before trying again.')
  ).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000)
  })
  expect(post).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Start verification' }))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(post).toHaveBeenCalledTimes(2)
  expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1])
})

test('the final expiry check respects the server cooldown and discovers a binding in progress', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  const created = vi.fn()
  const pending = {
    Name: 'Alice',
    Status: 'pending',
    CanPoll: true,
    ExpiresAt: Date.now() / 1000 + 5,
  }
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        ...pending,
        SessionId: 'validation-na-one',
      },
    },
  })
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          ...pending,
          BytedToken: 'validation-na-one',
          H5Link: 'https://verify.example/face',
          NextPollAt: Date.now() / 1000 + 30,
        },
      },
    })
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          ...pending,
          Status: 'verifying',
          BindingPending: true,
          BytedToken: 'validation-na-one',
        },
      },
    })
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          ...pending,
          Status: 'created',
          CanPoll: false,
          BytedToken: 'validation-na-one',
          GroupId: 'group-na-person',
        },
      },
    })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        initialSession={validationRecord()}
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={created}
      />
    </QueryClientProvider>
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  fireEvent.click(
    screen.getByRole('button', { name: 'Continue verification for Alice' })
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(29_999)
  })
  expect(
    screen.queryByRole('button', { name: 'Open verification' })
  ).not.toBeInTheDocument()
  expect(post).toHaveBeenCalledTimes(1)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1)
  })
  expect(post).toHaveBeenCalledTimes(2)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000)
  })
  expect(created).toHaveBeenCalledExactlyOnceWith('group-na-person')
})

test('a failed final expiry check pauses automatically until manual recovery', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  const pending = {
    Name: 'Alice',
    Status: 'pending',
    CanPoll: true,
    ExpiresAt: Date.now() / 1000 + 5,
  }
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        ...pending,
        SessionId: 'validation-na-one',
      },
    },
  })
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          ...pending,
          BytedToken: 'validation-na-one',
        },
      },
    })
    .mockRejectedValueOnce(new Error('Connection interrupted'))
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        initialSession={validationRecord()}
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  fireEvent.click(
    screen.getByRole('button', { name: 'Continue verification for Alice' })
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000)
  })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000)
  })
  expect(post).toHaveBeenCalledTimes(2)
  expect(
    screen.getByText(
      'Automatic checks paused. You can check this verification again.'
    )
  ).toBeVisible()
  expect(
    screen.getByRole('button', { name: 'Check verification' })
  ).toBeDisabled()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000)
  })
  expect(
    screen.getByRole('button', { name: 'Check verification' })
  ).toBeEnabled()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(post).toHaveBeenCalledTimes(2)
})

test('closing a verification cancels its scheduled final expiry check', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  const pending = {
    Name: 'Alice',
    Status: 'pending',
    CanPoll: true,
    ExpiresAt: Date.now() / 1000 + 5,
  }
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        ...pending,
        SessionId: 'validation-na-one',
      },
    },
  })
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        ...pending,
        BytedToken: 'validation-na-one',
      },
    },
  })
  const view = render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        initialSession={validationRecord()}
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  fireEvent.click(
    screen.getByRole('button', { name: 'Continue verification for Alice' })
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000)
  })
  view.unmount()
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(post).toHaveBeenCalledTimes(1)
})

test('a definite verification creation failure retains its error presentation', async () => {
  const user = userEvent.setup()
  vi.mocked(api.get).mockResolvedValue({
    data: { success: true, data: [{ Id: 7, Name: 'Portrait channel' }] },
  })
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        BytedToken: 'validation-na-one',
        Name: 'Alice',
        Status: 'failed',
        CanPoll: false,
        ExpiresAt: Date.now() / 1000 + 1800,
        Error: {
          Code: 'InvalidParameter',
          Message: 'The callback address was rejected',
        },
      },
    },
  })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await user.type(screen.getByLabelText('Name'), 'Alice')
  await user.click(screen.getByRole('button', { name: 'Start verification' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'The callback address was rejected'
  )
  expect(post).toHaveBeenCalledTimes(1)
})

test('a completed record opens its group without using the original verification authorization', async () => {
  const user = userEvent.setup()
  const record = validationRecord({
    Status: 'created',
    GroupId: 'group-alice',
    CanPoll: false,
    CanContinue: false,
    CanArchive: true,
    ExpiresAt: 1,
  })
  vi.mocked(api.get).mockResolvedValue({
    data: { success: true, data: record },
  })
  const post = vi.spyOn(api, 'post')
  const success = vi.spyOn(toast, 'success')
  const created = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='default'
        scope={{}}
        initialSession={record}
        onClose={vi.fn()}
        onCreated={created}
      />
    </QueryClientProvider>
  )
  await user.click(
    await screen.findByRole('button', { name: 'View person group' })
  )
  expect(created).toHaveBeenCalledExactlyOnceWith('group-alice')
  expect(post).not.toHaveBeenCalled()
  expect(success).not.toHaveBeenCalled()
  expect(
    screen.queryByRole('button', { name: 'Check verification' })
  ).not.toBeInTheDocument()
})

test.each([
  { name: 'expired result', Status: 'expired' as const, NeedsReview: true },
  { name: 'unknown creation', Status: 'unknown' as const, NeedsReview: true },
  {
    name: 'another sign-in',
    Status: 'pending' as const,
    NeedsReview: false,
    ContinueError: {
      Code: 'ValidationSessionMismatch',
      Message: 'Use the sign-in session that started this verification',
    },
  },
])('a record with $name has no ineffective continue action', async (state) => {
  const record = validationRecord({
    ...state,
    CanContinue: false,
    CanPoll: false,
  })
  vi.mocked(api.get).mockResolvedValue({
    data: { success: true, data: record },
  })
  const post = vi.spyOn(api, 'post')
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='default'
        scope={{}}
        initialSession={record}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await waitFor(() =>
    expect(api.get).toHaveBeenCalledWith(
      '/api/assets/validation/records/validation-na-one',
      expect.anything()
    )
  )
  expect(
    screen.queryByRole('button', { name: 'Continue verification for Alice' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: 'Check verification' })
  ).not.toBeInTheDocument()
  expect(post).not.toHaveBeenCalled()
  if (state.ContinueError) {
    expect(screen.getByText(state.ContinueError.Message)).toBeVisible()
  }
  if (state.NeedsReview) {
    expect(screen.getByText('Result needs review')).toBeVisible()
  }
})

test.each([
  { role: ROLE.USER, channelRead: false },
  { role: ROLE.ADMIN, channelRead: false },
])(
  'verification automatically selects a channel without exposing routing to role $role with channel read $channelRead',
  async ({ role, channelRead }) => {
    const user = userEvent.setup()
    useAuthStore.getState().auth.setUser({
      id: 1,
      username: 'caller',
      role,
      permissions: { admin_permissions: { channel: { read: channelRead } } },
    })
    vi.mocked(api.get).mockResolvedValue({
      data: {
        success: true,
        data: [
          { Id: 7, Name: 'Portrait channel' },
          { Id: 9, Name: 'Second channel' },
        ],
      },
    })
    const post = vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        success: true,
        data: {
          ...validationRecord(),
          BytedToken: 'validation-na-one',
          Error: { Code: 'UpstreamError', Message: 'Please try again later' },
        },
      },
    })
    render(
      <QueryClientProvider client={client}>
        <AssetValidationDialog
          project='studio'
          scope={{}}
          onClose={vi.fn()}
          onCreated={vi.fn()}
        />
      </QueryClientProvider>
    )
    await user.type(screen.getByLabelText('Name'), 'Alice')
    expect(screen.getByText('studio')).toBeVisible()
    expect(
      screen.queryByLabelText('Verification channel')
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Specify a channel' })
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Start verification' }))
    expect(post).toHaveBeenCalledWith(
      '/api/assets/actions',
      {
        Name: 'Alice',
        ProjectName: 'studio',
        IdempotencyKey: expect.any(String),
      },
      expect.anything()
    )
    expect(api.get).not.toHaveBeenCalled()
    expect(screen.queryByText('Portrait channel')).not.toBeInTheDocument()
    expect(screen.queryByText('Verification channel')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Diagnostic details' })
    ).not.toBeInTheDocument()
    expect(screen.getByText('Last check: Please try again later')).toBeVisible()
  }
)

test('an authorized administrator immediately sees channels and defaults to automatic verification', async () => {
  const user = userEvent.setup()
  vi.mocked(api.get).mockResolvedValue({
    data: { success: true, data: [{ Id: 7, Name: 'Portrait channel' }] },
  })
  useAuthStore.getState().auth.setUser({
    id: 1,
    username: 'admin',
    role: ROLE.ADMIN,
    permissions: { admin_permissions: { channel: { read: true } } },
  })
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: { ...validationRecord(), BytedToken: 'validation-na-one' },
    },
  })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  expect(
    screen.getByRole('combobox', { name: 'Verification channel' })
  ).toHaveValue('0')
  expect(
    screen.queryByRole('button', { name: 'Specify a channel' })
  ).not.toBeInTheDocument()
  expect(
    await screen.findByRole('option', { name: 'Portrait channel' })
  ).toBeVisible()
  await user.type(screen.getByLabelText('Name'), 'Alice')
  await user.click(screen.getByRole('button', { name: 'Start verification' }))
  expect(api.get).toHaveBeenCalledWith(
    '/api/assets/validation/channels',
    expect.objectContaining({
      params: { project_name: 'default', user_id: undefined },
    })
  )
  expect(post.mock.calls[0][1]).not.toHaveProperty('ChannelId')
})

test('an authorized administrator can explicitly choose an immediately visible channel', async () => {
  const user = userEvent.setup()
  useAuthStore.getState().auth.setUser({
    id: 1,
    username: 'admin',
    role: ROLE.ADMIN,
    permissions: { admin_permissions: { channel: { read: true } } },
  })
  vi.mocked(api.get).mockResolvedValue({
    data: {
      success: true,
      data: [
        { Id: 7, Name: 'Portrait channel' },
        { Id: 9, Name: 'Second channel' },
      ],
    },
  })
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        BytedToken: 'validation-na-one',
        ChannelId: 9,
      },
    },
  })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='studio'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await user.type(screen.getByLabelText('Name'), 'Alice')
  await screen.findByRole('option', { name: 'Second channel' })
  await user.selectOptions(
    await screen.findByLabelText('Verification channel'),
    '9'
  )
  await user.click(screen.getByRole('button', { name: 'Start verification' }))
  expect(post).toHaveBeenCalledWith(
    '/api/assets/actions',
    expect.objectContaining({ ChannelId: 9, ProjectName: 'studio' }),
    expect.anything()
  )
})

test('loading channel options does not prevent an administrator from starting automatic verification', async () => {
  const user = userEvent.setup()
  useAuthStore.getState().auth.setUser({
    id: 1,
    username: 'admin',
    role: ROLE.ADMIN,
    permissions: { admin_permissions: { channel: { read: true } } },
  })
  let finish!: (value: Awaited<ReturnType<typeof api.get>>) => void
  vi.mocked(api.get).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: { ...validationRecord(), BytedToken: 'validation-na-one' },
    },
  })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  expect(
    screen.getByRole('combobox', { name: 'Verification channel' })
  ).toHaveValue('0')
  await user.type(screen.getByLabelText('Name'), 'Alice')
  await user.click(screen.getByRole('button', { name: 'Start verification' }))
  await waitFor(() => expect(post).toHaveBeenCalledOnce())
  expect(post.mock.calls[0][1]).not.toHaveProperty('ChannelId')
  await act(async () =>
    finish({
      data: { success: true, data: [{ Id: 7, Name: 'Portrait channel' }] },
    })
  )
  expect(
    screen.queryByRole('combobox', { name: 'Verification channel' })
  ).not.toBeInTheDocument()
})

test('a manual result check shows progress and an explicit waiting result', async () => {
  const user = userEvent.setup()
  const record = validationRecord()
  vi.mocked(api.get).mockResolvedValue({
    data: { success: true, data: record },
  })
  let finish!: (response: unknown) => void
  const post = vi.spyOn(api, 'post').mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='default'
        scope={{}}
        initialSession={record}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await user.click(
    await screen.findByRole('button', {
      name: 'Continue verification for Alice',
    })
  )
  expect(screen.getByRole('button', { name: 'Checking...' })).toBeDisabled()
  await act(async () =>
    finish({
      data: {
        success: true,
        data: {
          ...record,
          BytedToken: record.SessionId,
          LastCheckedAt: Math.floor(Date.now() / 1000),
        },
      },
    })
  )
  expect(
    screen.getByText(
      'Verification is not complete yet. Finish the phone steps and wait for the next check.'
    )
  ).toBeVisible()
  expect(
    screen.getByRole('button', { name: 'Check verification' })
  ).toBeDisabled()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(post).toHaveBeenCalledTimes(1)
})

test('restoring waits for current permissions before enabling continuation', async () => {
  const user = userEvent.setup()
  const record = validationRecord()
  let finish!: (response: unknown) => void
  vi.mocked(api.get).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const post = vi.spyOn(api, 'post')
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='default'
        scope={{}}
        initialSession={record}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  const resume = screen.getByRole('button', {
    name: 'Continue verification for Alice',
  })
  expect(resume).toBeDisabled()
  await user.click(resume)
  await act(async () =>
    finish({
      data: {
        success: true,
        data: {
          ...record,
          CanContinue: false,
          ContinueError: {
            Code: 'ValidationReadOnly',
            Message: 'This credential has read-only access',
          },
        },
      },
    })
  )
  expect(
    await screen.findByText('This credential has read-only access')
  ).toBeVisible()
  expect(
    screen.queryByRole('button', { name: 'Continue verification for Alice' })
  ).not.toBeInTheDocument()
  expect(post).not.toHaveBeenCalled()
})

test.each(['empty', 'error'])(
  'an administrator can use automatic selection when channel options are %s',
  async (result) => {
    const user = userEvent.setup()
    useAuthStore.getState().auth.setUser({
      id: 1,
      username: 'admin',
      role: ROLE.ADMIN,
      permissions: { admin_permissions: { channel: { read: true } } },
    })
    if (result === 'empty') {
      vi.mocked(api.get).mockResolvedValue({
        data: { success: true, data: [] },
      })
    } else {
      vi.mocked(api.get).mockRejectedValue(new Error('Could not load channels'))
    }
    const post = vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        success: true,
        data: { ...validationRecord(), BytedToken: 'validation-na-one' },
      },
    })
    render(
      <QueryClientProvider client={client}>
        <AssetValidationDialog
          project='default'
          scope={{}}
          onClose={vi.fn()}
          onCreated={vi.fn()}
        />
      </QueryClientProvider>
    )
    await user.type(screen.getByLabelText('Name'), 'Alice')

    expect(
      await screen.findByText(
        result === 'empty'
          ? 'No material channel is available for human verification'
          : 'Could not load channels'
      )
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Start verification' })
    ).toBeEnabled()
    await user.click(screen.getByRole('button', { name: 'Start verification' }))
    expect(post.mock.calls[0][1]).not.toHaveProperty('ChannelId')
  }
)

test('a rate-limited session response keeps a neutral cooldown instead of reporting failed person verification', async () => {
  const user = userEvent.setup()
  vi.mocked(api.get).mockResolvedValue({
    data: { success: true, data: [{ Id: 7, Name: 'Portrait channel' }] },
  })
  vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        ...validationRecord(),
        BytedToken: 'validation-na-one',
        Status: 'failed',
        CanPoll: false,
        CanContinue: false,
        NextPollAt: Math.floor(Date.now() / 1000) + 60,
        Error: {
          Code: 'Throttling',
          Message: 'Human verification is busy; retry shortly',
        },
      },
    },
  })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await user.type(screen.getByLabelText('Name'), 'Alice')
  await user.click(screen.getByRole('button', { name: 'Start verification' }))
  expect(await screen.findByText('Waiting to retry')).toBeVisible()
  expect(screen.getByText(/Try again after/)).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.queryByText('Verification failed')).not.toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: 'Check verification' })
  ).not.toBeInTheDocument()
})

test('a removed manual channel blocks creation until the administrator switches back to automatic selection', async () => {
  const user = userEvent.setup()
  useAuthStore.getState().auth.setUser({
    id: 1,
    username: 'admin',
    role: ROLE.ADMIN,
    permissions: { admin_permissions: { channel: { read: true } } },
  })
  vi.mocked(api.get).mockResolvedValue({
    data: { success: true, data: [{ Id: 9, Name: 'Second channel' }] },
  })
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: { ...validationRecord(), BytedToken: 'validation-na-one' },
    },
  })
  render(
    <QueryClientProvider client={client}>
      <AssetValidationDialog
        project='default'
        scope={{}}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />
    </QueryClientProvider>
  )
  await user.type(screen.getByLabelText('Name'), 'Alice')

  await user.selectOptions(
    await screen.findByLabelText('Verification channel'),
    '9'
  )
  vi.mocked(api.get).mockResolvedValue({ data: { success: true, data: [] } })
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['assets'] })
  })
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'This verification channel is no longer available. Choose another channel or use automatic selection.'
  )
  expect(
    screen.getByRole('button', { name: 'Start verification' })
  ).toBeDisabled()
  expect(post).not.toHaveBeenCalled()
  await user.selectOptions(screen.getByLabelText('Verification channel'), '0')
  await user.click(screen.getByRole('button', { name: 'Start verification' }))
  expect(post.mock.calls[0][1]).not.toHaveProperty('ChannelId')
})

test.each([
  {
    role: ROLE.USER,
    code: 'ValidationConfigurationRequired',
    settings: false,
    guidance: false,
  },
  {
    role: ROLE.ADMIN,
    code: 'ValidationConfigurationRequired',
    settings: false,
    guidance: true,
  },
  {
    role: ROLE.SUPER_ADMIN,
    code: 'ValidationConfigurationRequired',
    settings: true,
    guidance: false,
  },
  {
    role: ROLE.SUPER_ADMIN,
    code: 'UpstreamError',
    settings: false,
    guidance: false,
  },
])(
  'configuration error $code gives role $role only the permitted settings action',
  async ({ role, code, settings, guidance }) => {
    const user = userEvent.setup()
    useAuthStore.getState().auth.setUser({ id: 1, username: 'caller', role })
    vi.mocked(api.get).mockResolvedValue({ data: { success: true, data: [] } })
    vi.spyOn(api, 'post').mockRejectedValue({
      response: {
        status: 503,
        data: {
          success: false,
          code,
          message: 'The verification service is unavailable',
        },
      },
    })
    const root = createRootRoute()
    const route = createRoute({
      getParentRoute: () => root,
      path: '/verify',
      component: () => (
        <AssetValidationDialog
          project='default'
          scope={{}}
          onClose={vi.fn()}
          onCreated={vi.fn()}
        />
      ),
    })
    const site = createRoute({
      getParentRoute: () => root,
      path: '/system-settings/site/$section',
    })
    const router = createRouter({
      routeTree: root.addChildren([route, site]),
      history: createMemoryHistory({ initialEntries: ['/verify'] }),
    })
    await router.load()
    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    )
    await user.type(await screen.findByLabelText('Name'), 'Alice')
    await user.click(screen.getByRole('button', { name: 'Start verification' }))
    expect(
      await screen.findByText('The verification service is unavailable')
    ).toBeVisible()
    if (settings) {
      expect(
        screen.getByRole('button', { name: 'Open site settings' })
      ).toHaveAttribute('href', '/system-settings/site/system-info')
    } else {
      expect(
        screen.queryByRole('button', { name: 'Open site settings' })
      ).not.toBeInTheDocument()
    }
    const assistance = screen.queryByText(
      'Ask a super administrator to check the server address in site settings.'
    )
    if (guidance) expect(assistance).toBeVisible()
    else expect(assistance).not.toBeInTheDocument()
    if (role === ROLE.SUPER_ADMIN) {
      expect(api.get).toHaveBeenCalledWith(
        '/api/assets/validation/channels',
        expect.anything()
      )
    } else {
      expect(api.get).not.toHaveBeenCalled()
    }
  }
)

test.each([2, 60])(
  'a rate-limited creation changes its label automatically when its $0 second cooldown ends',
  async (cooldownSeconds) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-02T00:00:00Z'))
    const record = validationRecord({
      Status: 'failed',
      CanContinue: false,
      CanPoll: false,
      NextPollAt: Date.now() / 1000 + cooldownSeconds,
      Error: {
        Code: 'Throttling',
        Message: 'Human verification is busy; retry shortly',
      },
    })
    const post = vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        success: true,
        data: { ...record, BytedToken: record.SessionId },
      },
    })
    render(
      <QueryClientProvider client={client}>
        <AssetValidationDialog
          project='default'
          scope={{}}
          onClose={vi.fn()}
          onCreated={vi.fn()}
        />
      </QueryClientProvider>
    )
    fireEvent.change(screen.getByLabelText('Name'), {
      target: { value: 'Alice' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Start verification' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.getByText('Waiting to retry')).toBeVisible()
    expect(screen.getByText(/Try again after/)).toBeVisible()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(cooldownSeconds * 1000)
    })
    expect(screen.getByText('Verification could not start')).toBeVisible()
    expect(screen.queryByText('Waiting to retry')).not.toBeInTheDocument()
    if (cooldownSeconds < 10) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync((10 - cooldownSeconds) * 1000)
      })
    }
    expect(screen.queryByText(/Try again after/)).not.toBeInTheDocument()
    expect(post).toHaveBeenCalledTimes(1)
  }
)
