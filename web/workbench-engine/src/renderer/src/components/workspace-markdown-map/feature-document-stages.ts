import type { IndexedMaterial, IndexedStep, IndexedTask } from './TaskMaterialsApi'

const developmentStages = new Map([
  ['Init', '初始化'],
  ['Research', '调研'],
  ['Brainstorming', '头脑风暴'],
  ['HLPlan', '高层设计'],
  ['Review(HL)', '架构评审'],
  ['Readiness', '实施准备'],
  ['LWPlan', '实施方案'],
  ['Review(LW)', '方案评审'],
  ['Impl', '实施'],
  ['Review(Impl)', '实施审查'],
  ['Archive', '交付归档']
])

export type StageDocument = { material: IndexedMaterial; step: IndexedStep }
export type FeatureStage = {
  kind: string
  title: string
  steps: IndexedStep[]
  files: StageDocument[]
}

export function groupFeatureStages(task: IndexedTask) {
  const stages = new Map<string, FeatureStage>()
  const steps = new Map(task.steps.map((step) => [step.id, step]))
  if (task.processKind === 'development') {
    for (const [kind, title] of developmentStages) {
      stages.set(kind, { kind, title, steps: [], files: [] })
    }
  }
  for (const step of task.steps) {
    const stage = stages.get(step.stage)
    if (stage) stage.steps.push(step)
    else
      stages.set(step.stage, {
        kind: step.stage,
        title: step.label || step.stage,
        steps: [step],
        files: []
      })
  }
  for (const material of task.materials) {
    const step = steps.get(material.stepId)
    if (step) stages.get(step.stage)!.files.push({ step, material })
  }
  return {
    stages: [...stages.values()],
    current: task.currentStepId ? steps.get(task.currentStepId)?.stage : undefined
  }
}

export function coverDocument(stage: FeatureStage, currentStepId?: string) {
  const primary = stage.files.filter(
    ({ step, material }) => step.id === currentStepId && material.role === 'primary'
  )
  const confirmed = primary.length === 1
  return { file: confirmed ? primary[0] : stage.files[0], confirmed }
}
