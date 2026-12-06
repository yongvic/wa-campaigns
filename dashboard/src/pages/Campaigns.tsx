import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Megaphone, Paperclip, Plus } from 'lucide-react';
import { CampaignProgress, CampaignStateNote, StatusBadge } from '../components/CampaignBits';
import { PageHeader } from '../components/PageHeader';
import { Pager } from '../components/Pager';
import { ScreenStatus } from '../components/ScreenStatus';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { campaignsApi } from '../services/api';
import { errorMessage, formatDate, isActive } from '../utils/format';
import './Campaigns.css';

const PAGE_SIZE = 20;

export function Campaigns() {
  const { t, i18n } = useTranslation();
  useDocumentTitle(t('campaigns.title'));
  const [page, setPage] = useState(0);

  const query = useQuery({
    queryKey: ['campaigns', page],
    queryFn: () => campaignsApi.list(PAGE_SIZE, page * PAGE_SIZE),
    placeholderData: keepPreviousData,
    // Refresh while something is moving; otherwise only on focus.
    refetchInterval: q => (q.state.data?.items.some(c => isActive(c.status)) ? 3000 : false),
  });

  const newButton = (
    <Link to="/campaigns/new" className="btn-primary">
      <Plus size={16} aria-hidden="true" /> {t('campaigns.new')}
    </Link>
  );

  return (
    <div className="campaign-product-page campaigns-page">
      <PageHeader title={t('campaigns.title')} subtitle={t('campaigns.subtitle')} actions={newButton} />

      {query.isLoading && <ScreenStatus kind="loading" title={t('common.loading')} />}

      {query.isError && !query.data && (
        <ScreenStatus
          kind="error"
          title={t('common.loadError')}
          description={errorMessage(t, query.error)}
          action={
            <button type="button" className="btn-secondary" onClick={() => void query.refetch()}>
              {t('common.retry')}
            </button>
          }
        />
      )}

      {query.data && query.data.total === 0 && (
        <ScreenStatus
          kind="empty"
          icon={<Megaphone size={40} aria-hidden="true" />}
          title={t('campaigns.empty')}
          description={t('campaigns.emptyDesc')}
          action={newButton}
        />
      )}

      {query.data && query.data.items.length > 0 && (
        <>
          <ul className="campaign-list">
            {query.data.items.map(campaign => (
              <li key={campaign.id}>
                <Link to={`/campaigns/${campaign.id}`} className="campaign-row">
                  <div className="campaign-row__head">
                    <StatusBadge status={campaign.status} />
                    <span className="campaign-row__date">
                      {t('campaigns.createdAt', { date: formatDate(campaign.createdAt, i18n.language) })}
                    </span>
                  </div>
                  <p className="campaign-row__message">{campaign.message || t('campaigns.noText')}</p>
                  {campaign.media.length > 0 && (
                    <p className="campaign-row__media">
                      <Paperclip size={14} aria-hidden="true" /> {t('campaigns.attachments', { count: campaign.media.length })}
                    </p>
                  )}
                  <CampaignProgress campaign={campaign} />
                  <CampaignStateNote campaign={campaign} />
                </Link>
              </li>
            ))}
          </ul>
          <Pager page={page} pageSize={PAGE_SIZE} total={query.data.total} onChange={setPage} />
        </>
      )}
    </div>
  );
}
