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
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type { UseFieldArrayReturn } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { DataTablePagination, useDataTable } from '@/components/data-table'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  SEGMENTED_SWITCH_CLASS,
  SEGMENTED_SWITCH_ITEM_CLASS,
} from '@/features/task-plugins/components/plugin-kind-switch'
import { useMediaQuery } from '@/hooks/use-media-query'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'

import {
  BillingRateTable,
  type BillingRateTableProps,
} from './billing-rate-table'
import type { BillingRatesFormValues } from './rates'
import type { BillingRateConfig } from './types'

export function GlobalRateList(
  props: {
    config: BillingRateConfig
    tableProps: Omit<BillingRateTableProps, 'rows'>
    invalidIndex?: number
    children: ReactNode
  } & Pick<
    UseFieldArrayReturn<BillingRatesFormValues, 'entries'>,
    'fields' | 'append'
  >
) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const [filter, setFilter] = useState('')
  const [status, setStatus] = useState('all')
  const isMobile = useMediaQuery('(max-width: 640px)')
  const [pagination, setPagination] = useState({
    pageIndex: 0,
    pageSize: isMobile ? 10 : 20,
  })
  const listRef = useRef<HTMLDivElement>(null)
  const revealPage = useRef(false)
  const [adding, setAdding] = useState(false)
  const [customName, setCustomName] = useState('')
  const [focusTarget, setFocusTarget] = useState<{ index: number }>()
  const setFocus = props.tableProps.form.setFocus

  // Filter on the saved snapshot so typing a rate never removes the active row.
  const configured = useMemo(
    () =>
      new Set(
        props.config.rules
          .filter((rule) => rule.rate !== null)
          .map((rule) => rule.model_name)
      ),
    [props.config.rules]
  )
  const models = useMemo(
    () => new Map(Object.entries(props.config.billing_models ?? {})),
    [props.config.billing_models]
  )
  const rows = useMemo(() => {
    const term = filter.trim().toLowerCase()
    const matches = new Set<string>()
    if (term) {
      for (const [alias, name] of models) {
        if (alias.toLowerCase().includes(term)) matches.add(name)
      }
    }
    return props.fields.flatMap((field, index) => {
      const name = field.model_name
      if (
        status !== 'all' &&
        configured.has(name) !== (status === 'configured')
      ) {
        return []
      }
      if (term && !name.toLowerCase().includes(term) && !matches.has(name)) {
        return []
      }
      return [{ ...field, index }]
    })
  }, [props.fields, configured, filter, models, status])
  const { pageSize } = pagination
  const pageIndex = Math.min(
    pagination.pageIndex,
    Math.max(0, Math.ceil(rows.length / pageSize) - 1)
  )
  const { table } = useDataTable({
    columns: [],
    data: rows,
    pagination: { pageIndex, pageSize },
    onPaginationChange: (update) => {
      revealPage.current = true
      setPagination(
        typeof update === 'function' ? update({ pageIndex, pageSize }) : update
      )
    },
    autoResetPageIndex: false,
    manualFiltering: true,
    manualSorting: true,
  })
  useLayoutEffect(() => {
    const list = listRef.current
    if (!revealPage.current || !list) return
    revealPage.current = false
    list.scrollTop = 0
    // On short screens the filters and batch actions can fill the viewport.
    list
      .querySelector('tbody input[name]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [pagination])
  const showRow = (index: number) => {
    setFilter('')
    setStatus('all')
    setPagination({ pageIndex: Math.floor(index / pageSize), pageSize })
    setFocusTarget({ index })
  }
  useEffect(() => {
    if (focusTarget) setFocus(`entries.${focusTarget.index}.rate`)
  }, [focusTarget, setFocus])

  const name = customName.trim()
  const indices = useMemo(
    () =>
      new Map(props.fields.map((field, index) => [field.model_name, index])),
    [props.fields]
  )
  const target = indices.get(name) ?? indices.get(models.get(name) ?? '')
  const invalidName =
    name.length > 0 &&
    (new TextEncoder().encode(name).length > 512 || /\p{Cc}/u.test(name))
  const submitName = () => {
    if (!name || invalidName || props.tableProps.disabled) return
    if (target === undefined) {
      props.append({ model_name: name, rate: '' }, { shouldFocus: false })
    }
    setCustomName('')
    setAdding(false)
    showRow(target ?? props.fields.length)
  }
  const filters = [
    { value: 'all', label: t('All'), count: props.fields.length },
    { value: 'configured', label: t('Configured'), count: configured.size },
    {
      value: 'inherited',
      label: t('Not configured'),
      count: props.fields.length - configured.size,
    },
  ]
  const invalidIndex = props.invalidIndex
  const visibleRows = table.getRowModel().rows.map((row) => row.original)
  const list = (
    <div
      ref={listRef}
      className='-mx-1 min-h-16 flex-1 space-y-3 overflow-y-auto p-1'
    >
      <Collapsible open={adding} onOpenChange={setAdding}>
        <div className='flex flex-wrap items-center gap-2'>
          <Input
            className='min-w-36 flex-1'
            aria-label={t('Search models')}
            placeholder={t('Search models')}
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value)
              setPagination({ pageIndex: 0, pageSize })
            }}
          />
          <ToggleGroup
            aria-label={t('Rate status')}
            value={[status]}
            onValueChange={(values) => {
              const next = values.find((value) => value !== status)
              if (next) {
                setStatus(next)
                setPagination({ pageIndex: 0, pageSize })
              }
            }}
            spacing={1}
            className={SEGMENTED_SWITCH_CLASS}
          >
            {filters.map((item) => (
              <ToggleGroupItem
                key={item.value}
                value={item.value}
                className={SEGMENTED_SWITCH_ITEM_CLASS}
              >
                {item.label}{' '}
                <span className='text-xs tabular-nums'>
                  {formatNumber(item.count, locale)}
                </span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <CollapsibleTrigger
            render={<Button type='button' variant='outline' size='sm' />}
          >
            {t('Add custom model')}
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent className='mt-2'>
          <div className='flex items-center gap-2'>
            <Input
              aria-label={t('Billing model')}
              aria-invalid={invalidName}
              placeholder={t('Billing model')}
              disabled={props.tableProps.disabled}
              value={customName}
              onChange={(event) => setCustomName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  submitName()
                }
              }}
            />
            <Button
              type='button'
              disabled={!name || invalidName || props.tableProps.disabled}
              onClick={submitName}
            >
              {target !== undefined ? t('View') : t('Add')}
            </Button>
          </div>
          {target !== undefined && (
            <p role='status' className='text-muted-foreground mt-1 text-xs'>
              {t('Model name already exists')}
            </p>
          )}
          {invalidName && (
            <p role='alert' className='text-destructive mt-1 text-xs'>
              {t('Invalid billing rate model name')}
            </p>
          )}
        </CollapsibleContent>
      </Collapsible>
      {props.children}
      {invalidIndex !== undefined &&
        !visibleRows.some((row) => row.index === invalidIndex) && (
          <div
            role='alert'
            className='text-destructive flex items-center gap-2 text-xs'
          >
            <span className='min-w-0 break-all'>
              {props.fields[invalidIndex]?.model_name} ·{' '}
              {t(
                'Enter a rate from 0 to 100 with up to six decimal places, or leave blank to inherit.'
              )}
            </span>
            <Button
              type='button'
              variant='outline'
              size='sm'
              onClick={() => showRow(invalidIndex)}
            >
              {t('View')}
            </Button>
          </div>
        )}
      <BillingRateTable {...props.tableProps} rows={visibleRows} />
    </div>
  )
  return (
    <>
      {list}
      <nav aria-label={t('Page')} className='shrink-0 border-t pt-2'>
        <DataTablePagination table={table} wrap />
      </nav>
    </>
  )
}
