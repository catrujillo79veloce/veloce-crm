"use client"

import React, { useState, useCallback, useMemo, useTransition } from "react"
import { Plus } from "lucide-react"
import { useI18n } from "@/lib/i18n/config"
import { LEAD_STATUSES, PRIORITIES } from "@/lib/constants"
import { formatCurrency } from "@/lib/utils"
import type { Lead, LeadStatus, Priority } from "@/lib/types"
import type { LeadsByStatus } from "@/app/actions/leads"
import {
  createLead,
  updateLead,
  updateLeadPosition,
  type CreateLeadInput,
  type UpdateLeadInput,
} from "@/app/actions/leads"
import { KanbanBoard, type KanbanColumnData } from "./KanbanBoard"
import { phoneDigits } from "@/lib/contacts/search-terms"
import { KanbanCard } from "./KanbanCard"
import { PipelineFilters } from "./PipelineFilters"
import { Button, Dialog, Input, Select, useToast } from "@/components/ui"
import { ContactPicker, type PickedContact } from "@/components/contacts/ContactPicker"
import { CONTACT_SOURCES } from "@/lib/constants"
import type { ContactSource } from "@/lib/types"

interface TeamMemberOption {
  id: string
  full_name: string
  email: string
  avatar_url: string | null
}

const CARDS_PER_COLUMN = 30

interface LeadKanbanProps {
  initialLeads: LeadsByStatus
  teamMembers: TeamMemberOption[]
}

export function LeadKanban({
  initialLeads,
  teamMembers,
}: LeadKanbanProps) {
  const { t, locale } = useI18n()
  const [, startTransition] = useTransition()
  const { toast } = useToast()
  const [leads, setLeads] = useState<LeadsByStatus>(initialLeads)
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [editingLead, setEditingLead] = useState<Lead | null>(null)

  // Filters
  const [filterAssignedTo, setFilterAssignedTo] = useState("")
  const [filterPriority, setFilterPriority] = useState("")
  const [filterSearch, setFilterSearch] = useState("")

  // Apply filters
  const filteredLeads = useMemo(() => {
    const result: LeadsByStatus = {}
    for (const [status, items] of Object.entries(leads)) {
      result[status] = items.filter((lead) => {
        if (filterAssignedTo && lead.assigned_to !== filterAssignedTo) return false
        if (filterPriority && lead.priority !== filterPriority) return false
        if (filterSearch) {
          const search = phoneDigits(filterSearch) ?? filterSearch.trim().toLowerCase()
          const contactName = lead.contact
            ? `${lead.contact.first_name} ${lead.contact.last_name} ${lead.contact.phone ?? ""}`.toLowerCase()
            : ""
          if (
            !lead.title.toLowerCase().includes(search) &&
            !contactName.includes(search)
          ) {
            return false
          }
        }
        return true
      })
    }
    return result
  }, [leads, filterAssignedTo, filterPriority, filterSearch])

  // Build columns for KanbanBoard
  const columns: KanbanColumnData<Lead>[] = useMemo(() => {
    return LEAD_STATUSES.map((status) => {
      const items = filteredLeads[status.value] || []
      const totalValue = items.reduce(
        (sum, lead) => sum + (lead.estimated_value || 0),
        0
      )
      return {
        id: status.value,
        title: status.label[locale],
        color: status.color,
        items,
        sumLabel: totalValue > 0 ? formatCurrency(totalValue) : undefined,
      }
    })
  }, [filteredLeads, locale])

  // Handle drag-and-drop. A lead that changes column goes to its top, like
  // with the stage selector: a drop position among leads that share the same
  // number would not survive a reload, and could hide it behind "Ver más".
  const handleCardMove = useCallback(
    (cardId: string, newColumnId: string, dropPosition: number) => {
      const from = Object.keys(leads).find((s) =>
        leads[s].some((l) => l.id === cardId)
      )
      if (!from) return
      const original = leads[from].find((l) => l.id === cardId)!
      const stage = newColumnId as LeadStatus
      const changesStage = from !== newColumnId
      // The drop index counts the cards on screen, which may be filtered.
      const others = (filteredLeads[newColumnId] || []).filter((l) => l.id !== cardId)
      const above = changesStage ? undefined : others[dropPosition - 1]
      const moved = {
        ...original,
        status: stage,
        position: above?.position ?? (leads[newColumnId]?.[0]?.position ?? 0) - 1,
      }

      /** Takes the card out of wherever it is and puts `lead` after `afterId`. */
      const place = (lead: Lead, column: string, afterId: string | undefined) =>
        setLeads((prev) => {
          const next: LeadsByStatus = {}
          for (const status of Object.keys(prev)) {
            next[status] = prev[status].filter((l) => l.id !== cardId)
          }
          const target = [...(next[column] || [])]
          target.splice(target.findIndex((l) => l.id === afterId) + 1, 0, lead)
          next[column] = target
          return next
        })

      const originalIndex = leads[from].indexOf(original)
      place(moved, newColumnId, above?.id)

      startTransition(async () => {
        const { error } = changesStage
          ? await updateLead(cardId, { status: stage })
          : await updateLeadPosition(cardId, stage, above?.position ?? null)
        if (error) {
          // Only this card goes back: others may have moved in the meantime.
          place(original, from, leads[from][originalIndex - 1]?.id)
          toast("error", "No se guardó el cambio. Inténtalo otra vez.")
        }
      })
    },
    [leads, filteredLeads, toast]
  )

  // Create lead handler
  const handleCreateLead = useCallback(
    async (data: CreateLeadInput) => {
      const result = await createLead(data)
      if (result.data) {
        setLeads((prev) => {
          const next = { ...prev }
          next["new"] = [result.data!, ...(next["new"] || [])]
          return next
        })
        setShowCreateDialog(false)
      }
      return result
    },
    []
  )

  const handleUpdateLead = useCallback(
    async (id: string, data: UpdateLeadInput) => {
      const result = await updateLead(id, data)
      if (result.data) {
        const saved = result.data
        setLeads((prev) => {
          const next = { ...prev }
          if (data.status) {
            // New stage: out of its column, to the top of the other one.
            for (const status of Object.keys(next)) {
              next[status] = next[status].filter((l) => l.id !== id)
            }
            next[saved.status] = [saved, ...(next[saved.status] || [])]
            return next
          }
          for (const status of Object.keys(next)) {
            next[status] = next[status].map((l) => (l.id === id ? saved : l))
          }
          return next
        })
        setEditingLead(null)
      }
      return result
    },
    []
  )

  const renderCard = useCallback(
    (lead: Lead, dragHandle: { ref: (el: HTMLElement | null) => void; listeners: Record<string, React.EventHandler<React.SyntheticEvent>> | undefined }) => (
      <KanbanCard lead={lead} locale={locale} onEdit={() => setEditingLead(lead)} dragHandle={dragHandle} />
    ),
    [locale]
  )

  return (
    <div className="flex flex-col gap-4">
      {/* Top bar: filters + add button */}
      <div className="flex items-center gap-3 flex-wrap">
        <PipelineFilters
          teamMembers={teamMembers}
          assignedTo={filterAssignedTo}
          onAssignedToChange={setFilterAssignedTo}
          priority={filterPriority}
          onPriorityChange={setFilterPriority}
          search={filterSearch}
          onSearchChange={setFilterSearch}
        />
        <div className="ml-auto">
          <Button onClick={() => setShowCreateDialog(true)} size="sm">
            <Plus className="h-4 w-4" />
            {t.leads.newLead}
          </Button>
        </div>
      </div>

      {/* Kanban board */}
      <KanbanBoard
        columns={columns}
        onCardMove={handleCardMove}
        onCardClick={setEditingLead}
        renderCard={renderCard}
        pageSize={CARDS_PER_COLUMN}
      />

      {/* Create lead dialog */}
      <CreateLeadDialog
        open={showCreateDialog}
        onClose={() => setShowCreateDialog(false)}
        onSubmit={handleCreateLead}
        teamMembers={teamMembers}
      />

      {/* Edit lead dialog */}
      {editingLead && (
        <EditLeadDialog
          lead={editingLead}
          onClose={() => setEditingLead(null)}
          onSubmit={(data) => handleUpdateLead(editingLead.id, data)}
          teamMembers={teamMembers}
        />
      )}
    </div>
  )
}

/* ------ Edit Lead Dialog ------ */

function EditLeadDialog({
  lead,
  onClose,
  onSubmit,
  teamMembers,
}: {
  lead: Lead
  onClose: () => void
  onSubmit: (data: UpdateLeadInput) => Promise<{ data: Lead | null; error: string | null }>
  teamMembers: TeamMemberOption[]
}) {
  const { t, locale } = useI18n()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [title, setTitle] = useState(lead.title)
  const [stage, setStage] = useState<LeadStatus>(lead.status)
  const [priority, setPriority] = useState<Priority>(lead.priority)
  const [estimatedValue, setEstimatedValue] = useState(
    lead.estimated_value != null ? String(lead.estimated_value) : ""
  )
  const [assignedTo, setAssignedTo] = useState(lead.assigned_to || "")
  const [source, setSource] = useState<string>(lead.source || "")
  const [expectedCloseDate, setExpectedCloseDate] = useState(
    lead.expected_close_date ? lead.expected_close_date.slice(0, 10) : ""
  )
  const [lostReason, setLostReason] = useState(lead.lost_reason || "")

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!title.trim()) {
      setError(locale === "es" ? "El título es requerido" : "Title is required")
      return
    }
    setLoading(true)
    setError(null)

    const result = await onSubmit({
      title: title.trim(),
      priority,
      estimated_value: estimatedValue ? Number(estimatedValue) : null,
      assigned_to: assignedTo || null,
      source: (source as ContactSource) || null,
      expected_close_date: expectedCloseDate || null,
      lost_reason: lostReason || null,
      // Sent only when it changed: it also moves the card and the close date.
      ...(stage !== lead.status ? { status: stage } : {}),
    })

    setLoading(false)
    if (result.error) setError(result.error)
  }

  const memberOptions = [
    { value: "", label: locale === "es" ? "Sin asignar" : "Unassigned" },
    ...teamMembers.map((m) => ({ value: m.id, label: m.full_name })),
  ]

  const priorityOptions = PRIORITIES.map((p) => ({
    value: p.value,
    label: p.label[locale],
  }))

  const sourceOptions = [
    { value: "", label: locale === "es" ? "Sin fuente" : "No source" },
    ...CONTACT_SOURCES.map((s) => ({ value: s.value, label: s.label[locale] })),
  ]

  const stageOptions = LEAD_STATUSES.map((s) => ({
    value: s.value,
    label: s.label[locale],
  }))

  const contactName = lead.contact
    ? `${lead.contact.first_name} ${lead.contact.last_name}`
    : ""

  return (
    <Dialog
      open
      onClose={onClose}
      title={locale === "es" ? "Editar Lead" : "Edit Lead"}
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        {contactName && (
          <p className="text-sm text-gray-500">
            {locale === "es" ? "Contacto: " : "Contact: "}
            <span className="font-medium text-gray-700">{contactName}</span>
          </p>
        )}

        {/* The only way to move a lead from a phone: there is no dragging there. */}
        <Select
          label={locale === "es" ? "Etapa" : "Stage"}
          options={stageOptions}
          value={stage}
          onChange={(e) => setStage(e.target.value as LeadStatus)}
        />

        <Input
          label={locale === "es" ? "Título del Lead" : "Lead Title"}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          required
        />

        <div className="grid grid-cols-2 gap-3">
          <Select
            label={t.leads.priority}
            options={priorityOptions}
            value={priority}
            onChange={(e) => setPriority(e.target.value as Priority)}
          />
          <Input
            label={t.leads.estimatedValue}
            type="number"
            value={estimatedValue}
            onChange={(e) => setEstimatedValue(e.target.value)}
            placeholder="0"
            min="0"
          />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <Select
            label={locale === "es" ? "Fuente" : "Source"}
            options={sourceOptions}
            value={source}
            onChange={(e) => setSource(e.target.value)}
          />
          <Input
            label={locale === "es" ? "Fecha cierre estimada" : "Expected close date"}
            type="date"
            value={expectedCloseDate}
            onChange={(e) => setExpectedCloseDate(e.target.value)}
          />
        </div>

        <Select
          label={locale === "es" ? "Asignar a" : "Assign to"}
          options={memberOptions}
          value={assignedTo}
          onChange={(e) => setAssignedTo(e.target.value)}
        />

        {stage === "lost" && (
          <Input
            label={locale === "es" ? "Razón de pérdida" : "Lost reason"}
            value={lostReason}
            onChange={(e) => setLostReason(e.target.value)}
          />
        )}

        {error && <p className="text-sm text-red-600">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            {t.common.cancel}
          </Button>
          <Button type="submit" loading={loading}>
            {t.common.save}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

/* ------ Create Lead Dialog ------ */

function CreateLeadDialog({
  open,
  onClose,
  onSubmit,
  teamMembers,
}: {
  open: boolean
  onClose: () => void
  onSubmit: (data: CreateLeadInput) => Promise<{ data: Lead | null; error: string | null }>
  teamMembers: TeamMemberOption[]
}) {
  const { t, locale } = useI18n()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [contact, setContact] = useState<PickedContact | null>(null)
  const [title, setTitle] = useState("")
  const [priority, setPriority] = useState<Priority>("medium")
  const [estimatedValue, setEstimatedValue] = useState("")
  const [assignedTo, setAssignedTo] = useState("")

  const resetForm = () => {
    setContact(null)
    setTitle("")
    setPriority("medium")
    setEstimatedValue("")
    setAssignedTo("")
    setError(null)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!contact || !title) {
      setError(locale === "es" ? "Contacto y titulo son requeridos" : "Contact and title are required")
      return
    }

    setLoading(true)
    setError(null)

    const result = await onSubmit({
      contact_id: contact.id,
      title,
      priority,
      estimated_value: estimatedValue ? Number(estimatedValue) : null,
      assigned_to: assignedTo || null,
    })

    setLoading(false)

    if (result.error) {
      setError(result.error)
    } else {
      resetForm()
    }
  }

  const handleClose = () => {
    resetForm()
    onClose()
  }

  const memberOptions = [
    { value: "", label: locale === "es" ? "Sin asignar" : "Unassigned" },
    ...teamMembers.map((m) => ({ value: m.id, label: m.full_name })),
  ]

  const priorityOptions = PRIORITIES.map((p) => ({
    value: p.value,
    label: p.label[locale],
  }))

  return (
    <Dialog open={open} onClose={handleClose} title={t.leads.newLead}>
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <ContactPicker key={String(open)} value={contact} onChange={setContact} locale={locale} />

        <Input
          label={locale === "es" ? "Titulo del Lead" : "Lead Title"}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={
            locale === "es"
              ? "Ej: Bicicleta de ruta Tarmac"
              : "E.g: Road bike Tarmac"
          }
          required
        />

        <div className="grid grid-cols-2 gap-3">
          <Select
            label={t.leads.priority}
            options={priorityOptions}
            value={priority}
            onChange={(e) => setPriority(e.target.value as Priority)}
          />

          <Input
            label={t.leads.estimatedValue}
            type="number"
            value={estimatedValue}
            onChange={(e) => setEstimatedValue(e.target.value)}
            placeholder="0"
            min="0"
          />
        </div>

        <Select
          label={locale === "es" ? "Asignar a" : "Assign to"}
          options={memberOptions}
          value={assignedTo}
          onChange={(e) => setAssignedTo(e.target.value)}
        />

        {error && (
          <p className="text-sm text-red-600">{error}</p>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="secondary" onClick={handleClose}>
            {t.common.cancel}
          </Button>
          <Button type="submit" loading={loading}>
            {t.common.create}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
