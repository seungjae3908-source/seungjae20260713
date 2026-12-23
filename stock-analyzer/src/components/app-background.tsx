import { useSettings } from '@/lib/settings';
import { MemberPrivacyWatermark } from '@/components/member-privacy-watermark';

// Theme-aware backdrop. In dark mode it renders the flat #0B0E13 professional
// base; in light mode it renders a soft light gradient so the
// translucent cards keep their contrast. The backdrop must follow the active
// theme, otherwise a hardcoded dark base would show through the translucent
// app shell and make light mode look dark.
export function AppBackground() {
  const { settings } = useSettings();

  const background = settings.theme === 'light'
    ? (
        <div className="fixed inset-0 z-0 bg-[#dfe6f0]">
          <div
            className="absolute inset-0"
            style={{
              background:
                'radial-gradient(120% 80% at 50% -10%, rgba(37,99,235,0.08) 0%, rgba(223,230,240,0) 45%), linear-gradient(180deg, #e6ebf3 0%, #dfe6f0 55%, #d6dee9 100%)',
            }}
          />
        </div>
      )
    : (
        <div className="fixed inset-0 z-0 bg-[#dfe6f0]" />
      );

  return (
    <>
      {background}
      <MemberPrivacyWatermark />
    </>
  );
}
