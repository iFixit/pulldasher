/**
 * The Merged tab's deploy-stage dot, whose form says the stage: outlined
 * slate is pending (waiting for the next deploy, or deploying), filled green
 * is done (on production, or live as merged), filled red is a failed deploy.
 * Its own file so the Legend draws it without the tab's code.
 */
export function StageDot({ tone }: { tone: 'ok' | 'slate' | 'bad' }) {
   return tone !== 'slate' ? (
      <span
         aria-hidden
         className="inline-block size-[7px] flex-none rounded-full"
         style={{ background: tone === 'ok' ? 'var(--ok)' : 'var(--bad)' }}
      />
   ) : (
      <span
         aria-hidden
         className="inline-block size-[7px] flex-none rounded-full border-[1.5px]"
         style={{ borderColor: 'var(--slate)' }}
      />
   );
}
