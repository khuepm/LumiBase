import { AlertTriangle } from 'lucide-react';
import { CONDITION_UPGRADE_ACTIONS, type ConditionUpgradeAction, type FlowUpgradeFinding } from '@lumibase/contracts';
import { useFlowsT } from './flows-i18n';

/**
 * A condition stored without branches (E06): what it does today, and one button
 * per meaning it could be given. The editor never picks one by itself.
 */
export function LegacyConditionNotice({
  finding,
  onChoose,
}: {
  finding: FlowUpgradeFinding;
  onChoose: (action: ConditionUpgradeAction) => void;
}) {
  const t = useFlowsT();
  const to = (target: string | null | undefined) => target ?? t('condition.end');
  return (
    <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs" data-testid="legacy-condition">
      <p className="flex items-start gap-1.5 font-medium text-amber-700 dark:text-amber-400">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        {t('condition.legacyTitle')}
      </p>
      <p className="break-words text-muted-foreground">
        {t('condition.today', {
          onTrue: to(finding.today?.onTrue),
          onFalse: to(finding.today?.onFalse),
          onThrow: to(finding.today?.onThrow),
        })}
      </p>
      <p className="text-muted-foreground">{t(finding.pathValid ? 'condition.choose' : 'condition.pathInvalid')}</p>
      <div className="grid gap-1.5">
        {CONDITION_UPGRADE_ACTIONS.filter((action) => finding.actions?.[action]).map((action) => (
          <button
            key={action}
            type="button"
            onClick={() => onChoose(action)}
            className="rounded-md border bg-background px-2 py-1.5 text-start text-xs font-medium hover:bg-accent"
          >
            {t(`condition.actions.${action}`)}
          </button>
        ))}
      </div>
    </div>
  );
}
