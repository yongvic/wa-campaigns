import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, Download, FileText, Film, ImageIcon, Pause, Play, RotateCcw, Trash2, XCircle } from 'lucide-react';
import { CampaignCounts, CampaignProgress, CampaignStateNote, StatusBadge } from '../components/CampaignBits';
import { PageHeader } from '../components/PageHeader';
import { Pager } from '../components/Pager';
import { ScreenStatus } from '../components/ScreenStatus';
import { useToast } from '../components/Toast';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { ApiError, campaignsApi, type Campaign, type RecipientFilter } from '../services/api';
import { errorMessage, formatBytes, formatDate, formatPhone, isActive, formatSeconds } from '../utils/format';
import './Campaigns.css';

const PAGE_SIZE = 50;
const FILTERS: RecipientFilter[] = ['all', 'pending', 'sent', 'failed', 'skipped', 'cancelled'];
type Action = 'pause' | 'resume' | 'cancel' | 'retry' | 'delete';

const mediaIcons = { image: ImageIcon, video: Film, file: FileText };

export function CampaignDetail() {
  const { id = '' } = useParams();
  const { t, i18n } = useTranslation();
  useDocumentTitle(t('detail.title'));
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [filter, setFilter] = useState<RecipientFilter>('all');
  const [page, setPage] = useState(0);

  const campaignQuery = useQuery({
    queryKey: ['campaign', id],
    queryFn: () => campaignsApi.get(id),
    refetchInterval: q => (q.state.data && isActive(q.state.data.status) ? 2000 : false),
    retry: (count, err) => !(err instanceof ApiError && err.status === 404) && count < 1,
  });
  const campaign = campaignQuery.data;
  const live = Boolean(campaign && isActive(campaign.status));

  const recipientsQuery = useQuery({
    queryKey: ['campaign-recipients', id, filter, page],
    queryFn: () => campaignsApi.recipients(id, filter, PAGE_SIZE, page * PAGE_SIZE),
    enabled: Boolean(campaign),
    placeholderData: keepPreviousData,
    refetchInterval: live ? 3000 : false,
  });

  const action = useMutation({
    mutationFn: async (kind: Action): Promise<Campaign | null> => {
      switch (kind) {
        case 'pause':
          return campaignsApi.pause(id);
        case 'resume':
          return campaignsApi.resume(id);
        case 'cancel':
          return campaignsApi.cancel(id);
        case 'retry':
          return campaignsApi.retry(id);
        case 'delete':
          await campaignsApi.remove(id);
          return null;
      }
    },
    onSuccess: (updated, kind) => {
      toast.success(t(`detail.done.${kind}`));
      void queryClient.invalidateQueries({ queryKey: ['campaigns'] });
      if (kind === 'delete') {
        queryClient.removeQueries({ queryKey: ['campaign', id] });
        navigate('/campaigns');
        return;
      }
      if (updated) queryClient.setQueryData(['campaign', id], updated);
      void queryClient.invalidateQueries({ queryKey: ['campaign-recipients', id] });
    },
    onError: err => toast.error(errorMessage(t, err)),
  });

  const run = (kind: Action) => {
    const needsConfirm = kind === 'cancel' || kind === 'delete' || kind === 'retry';
    if (needsConfirm && !window.confirm(t(`detail.confirm.${kind}`))) return;
    action.mutate(kind);
  };

  if (campaignQuery.isLoading) {
    return (
      <div className="campaign-product-page">
        <ScreenStatus kind="loading" title={t('common.loading')} />
      </div>
    );
  }

  if (!campaign) {
    const missing = campaignQuery.error instanceof ApiError && campaignQuery.error.status === 404;
    return (
      <div className="campaign-product-page">
        <ScreenStatus
          kind={missing ? 'empty' : 'error'}
          title={missing ? t('detail.notFound') : t('common.loadError')}
          description={missing ? undefined : errorMessage(t, campaignQuery.error)}
          action={
            <Link to="/campaigns" className="btn-secondary">
              <ChevronLeft size={16} aria-hidden="true" /> {t('detail.back')}
            </Link>
          }
        />
      </div>
    );
  }

  const busy = action.isPending;
  const canPause = campaign.status === 'queued' || campaign.status === 'running';
  const canResume = campaign.status === 'paused';
  const canCancel = isActive(campaign.status);
  const canDelete = !isActive(campaign.status);

  return (
    <div className="campaign-product-page campaigns-page">
      <Link to="/campaigns" className="back-link">
        <ChevronLeft size={16} aria-hidden="true" /> {t('detail.back')}
      </Link>
      <PageHeader
        title={t('detail.title')}
        badge={<StatusBadge status={campaign.status} />}
        subtitle={t('campaigns.createdAt', { date: formatDate(campaign.createdAt, i18n.language) })}
      />

      <section className="campaign-card">
        <CampaignStateNote campaign={campaign} />
        <CampaignProgress campaign={campaign} />
        <CampaignCounts campaign={campaign} />

        <div className="detail-actions">
          {canPause && (
            <button type="button" className="btn-secondary" disabled={busy} onClick={() => run('pause')}>
              <Pause size={16} aria-hidden="true" /> {t('detail.actions.pause')}
            </button>
          )}
          {canResume && (
            <button type="button" className="btn-primary" disabled={busy} onClick={() => run('resume')}>
              <Play size={16} aria-hidden="true" /> {t('detail.actions.resume')}
            </button>
          )}
          {campaign.retryable > 0 && (
            <button type="button" className="btn-secondary" disabled={busy} onClick={() => run('retry')}>
              <RotateCcw size={16} aria-hidden="true" /> {t('detail.actions.retry', { count: campaign.retryable })}
            </button>
          )}
          <a className="btn-secondary" href={campaignsApi.csvUrl(campaign.id)} download>
            <Download size={16} aria-hidden="true" /> {t('detail.exportCsv')}
          </a>
          {canCancel && (
            <button type="button" className="btn-danger" disabled={busy} onClick={() => run('cancel')}>
              <XCircle size={16} aria-hidden="true" /> {t('detail.actions.cancel')}
            </button>
          )}
          {canDelete && (
            <button type="button" className="btn-danger" disabled={busy} onClick={() => run('delete')}>
              <Trash2 size={16} aria-hidden="true" /> {t('detail.actions.delete')}
            </button>
          )}
        </div>

        <ul className="detail-meta">
          {campaign.startedAt && <li>{t('detail.startedAt', { date: formatDate(campaign.startedAt, i18n.language) })}</li>}
          {campaign.finishedAt && <li>{t('detail.finishedAt', { date: formatDate(campaign.finishedAt, i18n.language) })}</li>}
          <li>
            {t('detail.delays', {
              min: formatSeconds(campaign.delayMinMs, i18n.language),
              max: formatSeconds(campaign.delayMaxMs, i18n.language),
            })}
          </li>
        </ul>
      </section>

      <section className="campaign-card">
        <h3>{t('detail.message')}</h3>
        {campaign.message ? <pre className="message-preview">{campaign.message}</pre> : <p className="hint">{t('campaigns.noText')}</p>}
        {campaign.media.length > 0 && (
          <>
            <h3 className="section-title">{t('detail.media')}</h3>
            {campaign.message && (
              <p className="hint">{t('detail.order', { order: t(`wizard.order.${campaign.textPosition}`) })}</p>
            )}
            <ul className="detail-media">
              {campaign.media.map((m, index) => {
                const Icon = mediaIcons[m.kind];
                return (
                  <li key={`${index}-${m.name}`}>
                    <Icon size={16} aria-hidden="true" /> {m.name} <span className="hint">· {formatBytes(m.size)}</span>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </section>

      <section className="campaign-card">
        <h3>{t('detail.recipients')}</h3>
        <div className="source-tabs filter-tabs" role="tablist">
          {FILTERS.map(f => (
            <button
              key={f}
              type="button"
              role="tab"
              aria-selected={filter === f}
              className={filter === f ? 'active' : ''}
              onClick={() => {
                setFilter(f);
                setPage(0);
              }}
            >
              {t(`detail.filters.${f}`)}
            </button>
          ))}
        </div>

        {recipientsQuery.isError && <p className="error-text">{errorMessage(t, recipientsQuery.error)}</p>}
        {recipientsQuery.data && recipientsQuery.data.items.length === 0 && (
          <p className="hint">{t('detail.noRecipients')}</p>
        )}
        {recipientsQuery.data && recipientsQuery.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="recipients-table">
              <thead>
                <tr>
                  <th scope="col">{t('detail.phone')}</th>
                  <th scope="col">{t('detail.state')}</th>
                  <th scope="col">{t('detail.reason')}</th>
                </tr>
              </thead>
              <tbody>
                {recipientsQuery.data.items.map(r => (
                  <tr key={r.id}>
                    <td className="mono">{formatPhone(r.phone)}</td>
                    <td>
                      <span className={`recipient-status recipient-status--${r.status}`}>{t(`recipientStatus.${r.status}`)}</span>
                    </td>
                    <td className="hint">
                      {r.errorCode ? t(`recipientError.${r.errorCode}`) : ''}
                      {r.status === 'sent' && r.sentAt ? formatDate(r.sentAt, i18n.language) : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {recipientsQuery.data && (
          <Pager page={page} pageSize={PAGE_SIZE} total={recipientsQuery.data.total} onChange={setPage} />
        )}
      </section>
    </div>
  );
}
