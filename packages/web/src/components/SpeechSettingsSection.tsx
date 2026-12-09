import { Volume2 } from "lucide-react"
import { SpeechSettingsControls } from "./SpeechSettingsControls"
import { SectionCard } from "./ui"

export function SpeechSettingsSection() {
  return (
    <SectionCard
      title="语音朗读"
      description="选择朗读音色与语速，播放时可在浮窗中随时调整。"
      icon={<Volume2 className="h-4 w-4" />}
      iconTone="accent"
    >
      <SpeechSettingsControls />
    </SectionCard>
  )
}
