import {
  ALL_OPENCODE_LOCALES,
  getActiveLanguage,
  getLocaleDescriptor,
  saveLanguageConfig,
  tMitsu,
} from "@mitsucode/core/mitsu/i18n"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"

export function DialogLanguageList(props: { onClose?: () => void }) {
  const dialog = useDialog()
  const toast = useToast()
  const current = getActiveLanguage()

  const options = [
    {
      title: tMitsu("lang.auto.title", current),
      description: tMitsu("lang.auto.description", current),
      value: "auto",
      category: "Recommended",
    },
    ...ALL_OPENCODE_LOCALES.map((loc) => ({
      title: `${loc.nativeName} — ${loc.englishName}`,
      description: loc.code,
      value: loc.code,
      category: loc.core ? "OpenCode Core Locales" : "Additional OpenCode Locales",
    })),
  ]

  return (
    <DialogSelect
      title={tMitsu("lang.dialog.title", current)}
      searchInTitle
      titlePlaceholder={tMitsu("lang.dialog.placeholder", current)}
      options={options}
      current={current}
      onCancel={props.onClose}
      onSelect={(opt) => {
        const saved = saveLanguageConfig(opt.value)
        const desc = saved.language === "auto" ? undefined : getLocaleDescriptor(saved.language)
        const label = desc ? `${desc.nativeName} (${desc.code})` : "Auto"
        toast.show({
          variant: "success",
          title: tMitsu("lang.toast.updated.title", saved.language, { label }),
          message:
            saved.language === "auto"
              ? tMitsu("lang.toast.updated.auto", saved.language)
              : tMitsu("lang.toast.updated.fixed", saved.language, { label }),
          duration: 5000,
        })
        if (props.onClose) return props.onClose()
        dialog.clear()
      }}
    />
  )
}
