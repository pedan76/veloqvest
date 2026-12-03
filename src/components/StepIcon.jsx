import { ArrowUp, CheckCircle2, CornerUpRight, CornerUpLeft } from 'lucide-react'

export function renderStepIcon(step, size = 16) {
  const modifier = step?.maneuver?.modifier || ''
  const type = step?.maneuver?.type || ''

  if (type === 'arrive') return <CheckCircle2 size={size} className="step-icon arrive" />
  if (modifier.includes('right')) return <CornerUpRight size={size} className="step-icon right" />
  if (modifier.includes('left')) return <CornerUpLeft size={size} className="step-icon left" />
  return <ArrowUp size={size} className="step-icon straight" />
}

