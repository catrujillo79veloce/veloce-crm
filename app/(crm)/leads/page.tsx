import { getLeads, getTeamMembers } from "@/app/actions/leads"
import { LeadKanban } from "@/components/pipeline/LeadKanban"

export const dynamic = "force-dynamic"

export default async function LeadsPage() {
  const [leadsByStatus, teamMembers] = await Promise.all([
    getLeads(),
    getTeamMembers(),
  ])

  return (
    <div className="flex flex-col gap-4">
      <LeadKanban
        initialLeads={leadsByStatus}
        teamMembers={teamMembers}
      />
    </div>
  )
}
