import { useTranslation } from 'react-i18next';
import type { Campaign, CampaignStatus } from '../services/api';

export function StatusBadge({ status }: { status: CampaignStatus }) {
  const { t } = useTranslation();
  return <span className={`campaign-badge campaign-badge--${status}`}>{t(`campaigns.status.${status}`)}</span>;
}

export function CampaignProgress({ campaign }: { campaign: Campaign }) {
  const { t } = useTranslation();
  const { total, pending } = campaign.counts;
  const done = total - pending;
  const percent = total ? Math.round((done / total) * 100) : 0;
  return (
    <div className="campaign-progress">
      <div
        className="progress-track"
        role="progressbar"
        aria-label={t('campaigns.progressLabel')}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        aria-valuetext={t('campaigns.progressValue', { done, total })}
      >
        <div className="progress-fill" style={{ width: `${percent}%` }} />
      </div>
      <span className="progress-text">{t('campaigns.progressValue', { done, total })}</span>
    </div>
  );
}

export function CampaignCounts({ campaign }: { campaign: Campaign }) {
  const { t } = useTranslation();
  const keys = ['sent', 'failed', 'skipped', 'cancelled', 'pending'] as const;
  return (
    <dl className="campaign-counts">
      {keys
        .filter(key => key !== 'cancelled' || campaign.counts.cancelled > 0)
        .map(key => (
          <div key={key} className={`count count--${key}`}>
            <dt>{t(`campaigns.counts.${key}`)}</dt>
            <dd>{campaign.counts[key]}</dd>
          </div>
        ))}
    </dl>
  );
}

/** One line under the status: why it is paused, or where it is in the queue. */
export function CampaignStateNote({ campaign }: { campaign: Campaign }) {
  const { t } = useTranslation();
  if (campaign.status === 'paused' && campaign.pauseReason) {
    return <p className="state-note">{t(`campaigns.pauseReason.${campaign.pauseReason}`)}</p>;
  }
  if (campaign.status === 'queued' && campaign.queuePosition !== null) {
    return (
      <p className="state-note">
        {campaign.queuePosition > 0
          ? t('campaigns.queuePosition', { count: campaign.queuePosition })
          : t('campaigns.queueNext')}
      </p>
    );
  }
  return null;
}
