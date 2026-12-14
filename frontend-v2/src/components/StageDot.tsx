/**
 * The Merged tab's deploy-stage dot, whose form says the stage: outlined
 * slate is pending (waiting for the next deploy), filled green is done (on
 * production). Its own file so the Legend draws it without the tab's code.
 */
export function StageDot({ tone }: { tone: 'ok' | 'slate' }) {
   return tone === 'ok' ? (
      <span
         aria-hidden
         className="inline-block size-[7px] flex-none rounded-full"
         style={{ background: 'var(--ok)' }}
      />
   ) : (
      <span
         aria-hidden
         className="inline-block size-[7px] flex-none rounded-full border-[1.5px]"
         style={{ borderColor: 'var(--slate)' }}
      />
   );
}
