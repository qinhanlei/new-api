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
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, assert, expect, it, vi } from 'vitest'

import { usePricingData } from '@/features/pricing/hooks/use-pricing-data'
import {
  getDisplayGroupRatio,
  getModelBillingRate,
} from '@/features/pricing/lib/model-helpers'
import {
  formatFixedPrice,
  formatGroupPrice,
} from '@/features/pricing/lib/price'
import type { PricingModel } from '@/features/pricing/types'
import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { BillingRatesEditor } from '../billing-rates-editor'
import { billingRateChanges, billingRateInputSchema } from '../rates'

let client: QueryClient
const originalAdapter = api.defaults.adapter
afterEach(() => {
  cleanup()
  client?.clear()
  useAuthStore.getState().auth.reset()
  api.defaults.adapter = originalAdapter
  vi.restoreAllMocks()
})

const model: PricingModel = {
  id: 1,
  model_name: 'model-a',
  billing_model_name: 'model-a',
  quota_type: 0,
  model_ratio: 5,
  completion_ratio: 2,
  enable_groups: ['default', 'vip'],
  group_ratio: { default: 0.9, vip: 0 },
  effective_rates: {
    default: { rate: 0.6, source: 'user', version: 2, model_name: 'model-a' },
    vip: { rate: 0.6, source: 'user', version: 2, model_name: 'model-a' },
  },
}

it('uses the final user rate for token and fixed prices, including a free group', () => {
  expect(getDisplayGroupRatio(model)).toBe(0.6)
  expect(getModelBillingRate(model, 'vip')).toBe(0.6)
  expect(
    formatGroupPrice(
      model,
      'default',
      'input',
      'M',
      false,
      1,
      1,
      model.group_ratio ?? {}
    )
  ).toBe('$6')
  expect(
    formatFixedPrice(
      { ...model, quota_type: 1, model_price: 10 },
      'vip',
      false,
      1,
      1,
      model.group_ratio ?? {}
    )
  ).toBe('$6')
  const free: PricingModel = {
    ...model,
    effective_rates: {
      default: { rate: 0, source: 'user', version: 2, model_name: 'model-a' },
    },
  }
  expect(getModelBillingRate(free, 'default')).toBe(0)
})

it('preserves inherited, explicit free, full price, and cleared rule versions', () => {
  expect(
    billingRateChanges([{ model_name: 'model-a', rate: null, version: 3 }], {
      'model-a': '0',
      'model-b': '1',
      'model-c': '',
    })
  ).toEqual([
    { model_name: 'model-a', rate: '0', expected_version: 3 },
    { model_name: 'model-b', rate: '1', expected_version: 0 },
  ])
  expect(
    billingRateChanges([{ model_name: 'model-a', rate: '0', version: 4 }], {
      'model-a': '',
    })
  ).toEqual([{ model_name: 'model-a', rate: null, expected_version: 4 }])
  for (const invalid of [
    '-1',
    'NaN',
    'Infinity',
    '1e2',
    '0.0000001',
    '100.000001',
  ]) {
    expect(billingRateInputSchema.safeParse(invalid).success).toBe(false)
  }
})

it('keeps a rejected rate draft and saves an explicit free rate after confirmation', async () => {
  useAuthStore.getState().auth.setUser({ id: 1, username: 'root', role: 100 })
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  let rate = '0.8'
  let reject = true
  const changes: unknown[] = []
  api.defaults.adapter = async (config) => {
    let data: unknown = { success: true, data: {} }
    if (config.url === '/api/pricing') {
      data = {
        success: true,
        data: [model],
        vendors: [],
        group_ratio: { default: 0.9 },
      }
    }
    if (config.url === '/api/option/billing_rates') {
      if (config.method === 'post') {
        const body = JSON.parse(config.data)
        changes.push(body)
        if (reject) {
          return {
            data: {
              success: false,
              message: 'Billing rates changed; reload before saving',
            },
            status: 200,
            statusText: 'OK',
            headers: {},
            config,
          }
        }
        rate = body.changes[0].rate
      }
      data = {
        success: true,
        data: {
          billing_model_name: 'model-a',
          rules: [
            { model_name: 'model-a', rate, version: rate === '0.8' ? 2 : 3 },
          ],
          global_rules: [],
        },
      }
    }
    return { data, status: 200, statusText: 'OK', headers: {}, config }
  }
  const onDirtyChange = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <BillingRatesEditor modelName='model-a' onDirtyChange={onDirtyChange} />
    </QueryClientProvider>
  )
  const user = userEvent.setup()
  const input = await screen.findByRole('textbox', { name: 'Rate for model-a' })
  await user.clear(input)
  await user.type(input, '0')
  await user.click(screen.getByRole('button', { name: 'Save rates' }))
  await user.click(
    within(screen.getByRole('alertdialog')).getByRole('button', {
      name: 'Save rates',
    })
  )
  expect(
    await within(screen.getByRole('alertdialog')).findByRole('alert')
  ).toHaveTextContent('Billing rates changed; reload before saving')
  expect(input).toHaveValue('0')
  expect(onDirtyChange).toHaveBeenLastCalledWith(true)
  reject = false
  await user.click(
    within(screen.getByRole('alertdialog')).getByRole('button', {
      name: 'Save rates',
    })
  )
  await waitFor(() =>
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  )
  expect(changes.at(-1)).toEqual({
    changes: [{ model_name: 'model-a', rate: '0', expected_version: 2 }],
  })
  expect(screen.getByRole('button', { name: 'Save rates' })).toBeDisabled()
  expect(onDirtyChange).toHaveBeenLastCalledWith(false)
})

it('does not expose rate controls or request private rules for a non-root user', () => {
  useAuthStore
    .getState()
    .auth.setUser({ id: 2, username: 'administrator', role: 10 })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValue({ data: { success: true, data: {} } })
  render(
    <QueryClientProvider client={client}>
      <BillingRatesEditor userId={3} />
    </QueryClientProvider>
  )
  expect(
    screen.queryByRole('button', { name: 'Save rates' })
  ).not.toBeInTheDocument()
  expect(get.mock.calls.some(([url]) => url.includes('billing_rates'))).toBe(
    false
  )
})

it('drops the old user price immediately when switching accounts and removes its cached price', async () => {
  useAuthStore.getState().auth.setUser({ id: 7, username: 'first', role: 1 })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(['status'], {})
  client.setQueryData(['pricing', 7], {
    success: true,
    data: [model],
    vendors: [],
    group_ratio: {},
  })
  const get = vi.spyOn(api, 'get').mockImplementation(async (_url, config) => {
    if (config?.signal?.aborted) throw new Error('cancelled')
    return {
      data: {
        success: true,
        data: [{ ...model, model_name: 'second-price' }],
        vendors: [],
        group_ratio: {},
      },
    }
  })
  const { result } = renderHook(() => usePricingData(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
  expect(result.current.models[0].model_name).toBe('model-a')
  act(() =>
    useAuthStore.getState().auth.setUser({ id: 8, username: 'second', role: 1 })
  )
  expect(
    result.current.models.some((entry) => entry.model_name === 'model-a')
  ).toBe(false)
  await waitFor(() =>
    expect(result.current.models[0]?.model_name).toBe('second-price')
  )
  expect(get).toHaveBeenCalledWith(
    '/api/pricing',
    expect.objectContaining({
      disableDuplicate: true,
      signal: expect.anything(),
    })
  )
  await waitFor(() =>
    expect(client.getQueryData(['pricing', 7])).toBeUndefined()
  )
})

it('applies a batch rate only to selected models and restores inheritance without turning it into zero', async () => {
  useAuthStore.getState().auth.setUser({ id: 1, username: 'root', role: 100 })
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const rules = [
    { model_name: 'model-a', rate: '0.6', version: 3 },
    { model_name: 'model-b', rate: '0.5', version: 2 },
  ]
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url.endsWith('/billing_rates')) {
      return { data: { success: true, data: { rules, global_rules: [] } } }
    }
    if (url === '/api/pricing') {
      return {
        data: { success: true, data: [model], vendors: [], group_ratio: {} },
      }
    }
    return { data: { success: true, data: {} } }
  })
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        rules: [rules[0], { ...rules[1], rate: null, version: 3 }],
        global_rules: [],
      },
    },
  })
  render(
    <QueryClientProvider client={client}>
      <BillingRatesEditor userId={42} />
    </QueryClientProvider>
  )
  const user = userEvent.setup()
  await user.click(
    await screen.findByRole('checkbox', { name: 'Select model-b' })
  )
  const batch = screen.getByRole('textbox', {
    name: 'Rate for 1 selected models',
  })
  await user.type(batch, '0')
  await user.click(screen.getByRole('button', { name: 'Apply' }))
  expect(screen.getByRole('textbox', { name: 'Rate for model-b' })).toHaveValue(
    '0'
  )
  expect(screen.getByRole('textbox', { name: 'Rate for model-a' })).toHaveValue(
    '0.6'
  )
  await user.click(screen.getByRole('button', { name: 'Restore inheritance' }))
  expect(screen.getByRole('textbox', { name: 'Rate for model-b' })).toHaveValue(
    ''
  )
  await user.click(screen.getByRole('button', { name: 'Save rates' }))
  await user.click(
    within(screen.getByRole('alertdialog')).getByRole('button', {
      name: 'Save rates',
    })
  )
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith(
      '/api/user/42/billing_rates',
      { changes: [{ model_name: 'model-b', rate: null, expected_version: 2 }] },
      { params: undefined }
    )
  )
})

it.each([
  {
    source: 'effective',
    effective_rates: {
      default: {
        rate: 2,
        source: 'user' as const,
        version: 1,
        model_name: 'model-a',
      },
    },
    group_ratio: {} as Record<string, number>,
  },
  { source: 'legacy', effective_rates: undefined, group_ratio: { default: 2 } },
])(
  'uses only the available $source groups for the minimum price',
  ({ effective_rates, group_ratio }) => {
    expect(
      getDisplayGroupRatio({ ...model, effective_rates, group_ratio })
    ).toBe(2)
  }
)

it.each([
  { userId: 0, pricing: 'failed' },
  { userId: 42, pricing: 'empty' },
  { userId: 0, pricing: 'conflicting' },
])(
  'saves the server billing identity for user $userId when public pricing is $pricing',
  async ({ userId, pricing }) => {
    useAuthStore.getState().auth.setUser({ id: 1, username: 'root', role: 100 })
    client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    })
    const path = userId
      ? `/api/user/${userId}/billing_rates`
      : '/api/option/billing_rates'
    let config = {
      billing_model_name: 'server-billing-model',
      rules: [{ model_name: 'server-billing-model', rate: '0.8', version: 4 }],
      global_rules: [],
    }
    const get = vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === path) return { data: { success: true, data: config } }
      if (url === '/api/pricing') {
        if (pricing === 'failed') throw new Error('Pricing unavailable')
        return {
          data: {
            success: true,
            data:
              pricing === 'conflicting'
                ? [
                    {
                      ...model,
                      model_name: 'server-billing-model',
                      billing_model_name: 'wrong-model',
                    },
                  ]
                : [],
            vendors: [],
            group_ratio: {},
          },
        }
      }
      return { data: { success: true, data: {} } }
    })
    const post = vi.spyOn(api, 'post').mockImplementation(async () => {
      config = {
        ...config,
        rules: [
          { model_name: 'server-billing-model', rate: '0.6', version: 5 },
        ],
      }
      return { data: { success: true, data: config } }
    })
    render(
      <QueryClientProvider client={client}>
        <BillingRatesEditor userId={userId} modelName='client-alias' />
      </QueryClientProvider>
    )
    const user = userEvent.setup()
    const input = await screen.findByRole('textbox', {
      name: 'Rate for server-billing-model',
    })
    expect(input).toHaveValue('0.8')
    expect(get).toHaveBeenCalledWith(
      path,
      expect.objectContaining({ params: { model_name: 'client-alias' } })
    )
    expect(
      screen.queryByRole('textbox', { name: 'Rate for client-alias' })
    ).not.toBeInTheDocument()
    await user.clear(input)
    await user.type(input, '0.6')
    await user.click(screen.getByRole('button', { name: 'Save rates' }))
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', {
        name: 'Save rates',
      })
    )
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        path,
        {
          changes: [
            {
              model_name: 'server-billing-model',
              rate: '0.6',
              expected_version: 4,
            },
          ],
        },
        { params: { model_name: 'client-alias' } }
      )
    )
  }
)

it('blocks saving until retry resolves the server billing identity, even when public pricing contains the model', async () => {
  useAuthStore.getState().auth.setUser({ id: 1, username: 'root', role: 100 })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  let resolved = false
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/api/option/billing_rates') {
      return {
        data: {
          success: true,
          data: {
            rules: [],
            billing_model_name: resolved ? 'server-billing-model' : undefined,
          },
        },
      }
    }
    if (url === '/api/pricing') {
      return {
        data: { success: true, data: [model], vendors: [], group_ratio: {} },
      }
    }
    return { data: { success: true, data: {} } }
  })
  const post = vi.spyOn(api, 'post')
  render(
    <QueryClientProvider client={client}>
      <BillingRatesEditor modelName='model-a' />
    </QueryClientProvider>
  )
  expect(
    await screen.findByText('Unable to load billing rates')
  ).toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: 'Save rates' })
  ).not.toBeInTheDocument()
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  expect(post).not.toHaveBeenCalled()
  resolved = true
  await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }))
  expect(
    await screen.findByRole('textbox', {
      name: 'Rate for server-billing-model',
    })
  ).toBeInTheDocument()
})

it('keeps separate server billing identities when multiple model editors are open', async () => {
  useAuthStore.getState().auth.setUser({ id: 1, username: 'root', role: 100 })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.spyOn(api, 'get').mockImplementation(async (url, options) => {
    if (url === '/api/option/billing_rates') {
      const params = options?.params as { model_name: string }
      return {
        data: {
          success: true,
          data: {
            rules: [],
            billing_model_name: `billing-${params.model_name}`,
          },
        },
      }
    }
    return { data: { success: true, data: [], vendors: [], group_ratio: {} } }
  })
  render(
    <QueryClientProvider client={client}>
      <BillingRatesEditor modelName='first' />
      <BillingRatesEditor modelName='second' />
    </QueryClientProvider>
  )
  expect(
    await screen.findByRole('textbox', { name: 'Rate for billing-first' })
  ).toBeInTheDocument()
  expect(
    await screen.findByRole('textbox', { name: 'Rate for billing-second' })
  ).toBeInTheDocument()
})

function renderGlobalRates(config: {
  billing_models: Record<string, string>
  rules: { model_name: string; rate: string | null; version: number }[]
}) {
  useAuthStore.getState().auth.setUser({ id: 1, username: 'root', role: 100 })
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const get = vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/api/option/billing_rates') {
      return { data: { success: true, data: config } }
    }
    if (url === '/api/pricing') {
      return { data: { success: true, data: [model], vendors: [] } }
    }
    return { data: { success: true, data: {} } }
  })
  render(
    <QueryClientProvider client={client}>
      <BillingRatesEditor />
    </QueryClientProvider>
  )
  return { user: userEvent.setup(), get }
}

it('lists inherited billing models once, preserves exact rules and finds aliases outside public pricing', async () => {
  const longName = `provider/${'long-model-name-'.repeat(8)}`
  const { user, get } = renderGlobalRates({
    billing_models: { alias: longName, [longName]: longName, legacy: longName },
    rules: [
      { model_name: 'legacy', rate: '0', version: 1 },
      { model_name: 'retired', rate: null, version: 5 },
    ],
  })
  const name = await screen.findByText(longName)
  expect(name.closest('td')).toHaveClass('whitespace-normal', 'break-all')
  // The shared tbody fixes rows at 60px. Stacked mobile cells need auto height.
  expect(screen.getByRole('table', { name: 'Billing rates' })).toHaveClass(
    'max-sm:[&_tbody>tr]:h-auto'
  )
  expect(get).toHaveBeenCalledWith(
    '/api/option/billing_rates',
    expect.objectContaining({ params: { include_models: true } })
  )
  expect(
    screen.queryByRole('combobox', { name: 'Billing model' })
  ).not.toBeInTheDocument()
  expect(screen.getByLabelText('Rate for legacy')).toHaveValue('0')
  expect(screen.queryByLabelText('Rate for retired')).not.toBeInTheDocument()
  expect(screen.queryByLabelText('Rate for model-a')).not.toBeInTheDocument()
  expect(
    screen.getByRole('textbox', {
      name: /^Rate for provider.*long-model-name-$/,
    })
  ).toHaveValue('')
  expect(screen.getByRole('button', { name: 'Save rates' })).toBeDisabled()
  await user.type(
    screen.getByRole('textbox', { name: 'Search models' }),
    'ALIAS'
  )
  expect(screen.getByText(longName)).toBeVisible()
  expect(screen.queryByLabelText('Rate for legacy')).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: /^Configured/ }))
  expect(screen.getByText('No matching models')).toBeVisible()
  const pager = screen.getByRole('navigation', { name: 'Page' })
  expect(within(pager).getByText('0')).toBeVisible()
  expect(
    within(pager).getByRole('combobox', { name: 'Rows per page' })
  ).toBeEnabled()
  expect(
    within(pager).getByRole('button', { name: 'Go to next page' })
  ).toBeDisabled()
  await user.clear(screen.getByRole('textbox', { name: 'Search models' }))
  expect(screen.getByLabelText('Rate for legacy')).toBeVisible()
  expect(screen.queryByText(longName)).not.toBeInTheDocument()
})

it('keeps pagination below the rates and lets a single page shrink back to multiple pages', async () => {
  const names = Array.from({ length: 21 }, (_, i) => `model-${100 + i}`)
  const { user } = renderGlobalRates({
    billing_models: Object.fromEntries(names.map((name) => [name, name])),
    rules: [],
  })
  const table = await screen.findByRole('table', { name: 'Billing rates' })
  const pager = screen.getByRole('navigation', { name: 'Page' })
  expect(within(pager).getByText('21')).toBeVisible()
  expect(table).toAppearBefore(pager)
  expect(pager).toAppearBefore(
    screen.getByRole('button', { name: 'Save rates' })
  )
  const size = within(pager).getByRole('combobox', { name: 'Rows per page' })
  expect(size).toHaveTextContent('20')
  const list = table.closest<HTMLElement>('.overflow-y-auto')
  assert(list)
  // Leave room for both footer rows on short landscape screens.
  expect(list).toHaveClass('min-h-16', 'flex-1')
  const revealRow = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
  list.scrollTop = 200
  await user.click(
    within(pager).getByRole('button', { name: 'Go to last page' })
  )
  expect(list.scrollTop).toBe(0)
  expect(revealRow.mock.contexts).toContain(
    screen.getByLabelText('Rate for model-120')
  )
  await user.type(screen.getByLabelText('Rate for model-120'), '0.5')
  await user.click(screen.getByRole('checkbox', { name: 'Select model-120' }))
  await user.click(size)
  await user.click(screen.getByRole('option', { name: '50' }))
  expect(size).toHaveTextContent('50')
  expect(screen.getByLabelText('Rate for model-100')).toBeVisible()
  expect(screen.getByLabelText('Rate for model-120')).toHaveValue('0.5')
  expect(
    within(pager).getByRole('button', { name: 'Go to next page' })
  ).toBeDisabled()
  await user.click(size)
  await user.click(screen.getByRole('option', { name: '10' }))
  expect(screen.queryByLabelText('Rate for model-110')).not.toBeInTheDocument()
  await user.click(within(pager).getByRole('button', { name: /Go to page 3/ }))
  expect(screen.getByLabelText('Rate for model-120')).toHaveValue('0.5')
  expect(
    screen.getByRole('checkbox', { name: 'Select model-120' })
  ).toBeChecked()
  await user.type(screen.getByRole('textbox', { name: 'Search models' }), '100')
  expect(screen.getByLabelText('Rate for model-100')).toBeVisible()
  expect(size).toHaveTextContent('10')
})

it('uses ten rows on mobile and focuses an invalid custom model on its own page', async () => {
  const matchMedia = window.matchMedia
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
    ...matchMedia(query),
    matches: query === '(max-width: 640px)',
  }))
  const { user } = renderGlobalRates({
    billing_models: Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [i, `model-${i}`])
    ),
    rules: [],
  })
  const open = await screen.findByRole('button', { name: 'Add custom model' })
  const size = screen.getByRole('combobox', { name: 'Rows per page' })
  expect(size).toHaveTextContent('10')
  expect(size.closest('.flex-wrap')).toContainElement(
    screen.getByRole('button', { name: 'Go to next page' })
  )
  await user.click(open)
  await user.type(
    screen.getByRole('textbox', { name: 'Billing model' }),
    'custom{Enter}'
  )
  const input = screen.getByLabelText('Rate for custom')
  expect(input).toHaveFocus()
  await user.type(input, '101')
  await user.click(screen.getByRole('button', { name: 'Go to previous page' }))
  expect(screen.getByLabelText('Rate for model-0')).toBeVisible()
  await user.click(
    within(screen.getByRole('alert')).getByRole('button', { name: 'View' })
  )
  expect(screen.getByLabelText('Rate for custom')).toHaveFocus()
})

it('preserves changes across pages, submits only edited names with versions and keeps the catalog after saving', async () => {
  const names = Array.from({ length: 21 }, (_, i) => `model-${100 + i}`)
  const config = {
    billing_models: Object.fromEntries(names.map((name) => [name, name])),
    rules: [{ model_name: 'model-100', rate: null, version: 7 }],
  }
  const { user } = renderGlobalRates(config)
  const post = vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      success: true,
      data: {
        rules: [
          { model_name: 'model-100', rate: '0', version: 8 },
          { model_name: 'model-120', rate: '1', version: 1 },
        ],
      },
    },
  })
  await user.type(await screen.findByLabelText('Rate for model-100'), '0')
  expect(screen.queryByLabelText('Rate for model-120')).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Go to next page' }))
  await user.click(
    screen.getByRole('checkbox', { name: 'Select all visible models' })
  )
  await user.click(screen.getByRole('button', { name: 'Go to previous page' }))
  expect(screen.getByLabelText('Rate for model-100')).toHaveValue('0')
  await user.type(
    screen.getByRole('textbox', { name: 'Rate for 1 selected models' }),
    '1'
  )
  await user.click(screen.getByRole('button', { name: 'Apply' }))
  await user.click(screen.getByRole('button', { name: 'Save rates' }))
  const dialog = within(screen.getByRole('alertdialog'))
  expect(dialog.getByText('model-120')).toBeVisible()
  await user.click(dialog.getByRole('button', { name: 'Save rates' }))
  await waitFor(() =>
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  )
  expect(post).toHaveBeenCalledWith(
    '/api/option/billing_rates',
    {
      changes: [
        { model_name: 'model-100', rate: '0', expected_version: 7 },
        { model_name: 'model-120', rate: '1', expected_version: 0 },
      ],
    },
    { params: undefined }
  )
  expect(screen.getByLabelText('Rate for model-101')).toHaveValue('')
  expect(screen.getByRole('button', { name: 'Save rates' })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: /^Configured/ }))
  expect(screen.getByLabelText('Rate for model-120')).toHaveValue('1')
})

it('locates known aliases instead of duplicating them and discards a custom rate draft', async () => {
  const { user } = renderGlobalRates({
    billing_models: { alias: 'known' },
    rules: [],
  })
  const open = await screen.findByRole('button', { name: 'Add custom model' })
  await user.click(open)
  await user.type(
    screen.getByRole('textbox', { name: 'Billing model' }),
    ' alias '
  )
  await user.click(screen.getByRole('button', { name: 'View' }))
  expect(screen.getByLabelText('Rate for known')).toHaveFocus()
  expect(screen.queryByLabelText('Rate for alias')).not.toBeInTheDocument()
  await user.click(open)
  await user.type(
    screen.getByRole('textbox', { name: 'Billing model' }),
    'custom{Enter}'
  )
  const input = screen.getByLabelText('Rate for custom')
  expect(input).toHaveFocus()
  await user.type(input, '0.5')
  await user.click(screen.getByRole('button', { name: 'Discard changes' }))
  expect(screen.queryByLabelText('Rate for custom')).not.toBeInTheDocument()
  expect(screen.getByLabelText('Rate for known')).toHaveValue('')
})

it('keeps a draft in the inherited filter and locates an invalid rate hidden by search', async () => {
  const { user } = renderGlobalRates({
    billing_models: { first: 'first', 'model-a': 'model-a' },
    rules: [],
  })
  await user.click(
    await screen.findByRole('button', { name: /^Not configured/ })
  )
  const input = screen.getByLabelText('Rate for model-a')
  await user.type(input, '101')
  expect(input).toHaveAttribute('aria-invalid', 'true')
  expect(
    screen.queryByText('Uses the existing group rate')
  ).not.toBeInTheDocument()
  await user.type(
    screen.getByRole('textbox', { name: 'Search models' }),
    'first'
  )
  expect(screen.queryByLabelText('Rate for model-a')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Save rates' })).toBeDisabled()
  const alert = screen.getByRole('alert')
  expect(alert).toHaveTextContent('model-a')
  await user.click(within(alert).getByRole('button', { name: 'View' }))
  const restored = screen.getByLabelText('Rate for model-a')
  expect(restored).toHaveFocus()
  await user.clear(restored)
  await user.type(restored, '1')
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Save rates' })).toBeEnabled()
})

it('retains a rejected global draft until reload replaces the model catalog and rules', async () => {
  const { user, get } = renderGlobalRates({
    billing_models: { old: 'old' },
    rules: [],
  })
  vi.spyOn(api, 'post').mockResolvedValue({
    data: { success: false, message: 'Version conflict' },
  })
  const input = await screen.findByLabelText('Rate for old')
  await user.type(input, '0.5')
  await user.click(screen.getByRole('button', { name: 'Save rates' }))
  const dialog = within(screen.getByRole('alertdialog'))
  await user.click(dialog.getByRole('button', { name: 'Save rates' }))
  expect(await dialog.findByRole('alert')).toHaveTextContent('Version conflict')
  await user.click(dialog.getByRole('button', { name: 'Cancel' }))
  expect(input).toHaveValue('0.5')
  get.mockResolvedValueOnce({
    data: {
      success: true,
      data: {
        billing_models: { fresh: 'fresh' },
        rules: [{ model_name: 'external', rate: '0', version: 1 }],
      },
    },
  })
  await user.click(
    screen.getByRole('button', { name: 'Reload and discard changes' })
  )
  expect(await screen.findByLabelText('Rate for fresh')).toHaveValue('')
  expect(screen.getByLabelText('Rate for external')).toHaveValue('0')
  expect(screen.queryByLabelText('Rate for old')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Save rates' })).toBeDisabled()
})
