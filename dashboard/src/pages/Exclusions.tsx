import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Loader2, Plus, Trash2 } from 'lucide-react';
import { PageHeader } from '../components/PageHeader';
import { Pager } from '../components/Pager';
import { ScreenStatus } from '../components/ScreenStatus';
import { useToast } from '../components/Toast';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { optOutsApi } from '../services/api';
import { splitPhoneLines } from '../utils/campaignContacts';
import { errorMessage, formatDate, formatPhone } from '../utils/format';
import './Campaigns.css';

const PAGE_SIZE = 50;

export function Exclusions() {
  const { t, i18n } = useTranslation();
  useDocumentTitle(t('exclusions.title'));
  const toast = useToast();
  const queryClient = useQueryClient();
  const [text, setText] = useState('');
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [page, setPage] = useState(0);
  const [invalid, setInvalid] = useState<string[]>([]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(search.trim());
      setPage(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  const listQuery = useQuery({
    queryKey: ['opt-outs', debounced, page],
    queryFn: () => optOutsApi.list(debounced, PAGE_SIZE, page * PAGE_SIZE),
    placeholderData: keepPreviousData,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['opt-outs'] });
    // Waiting recipients of running campaigns may just have been skipped.
    void queryClient.invalidateQueries({ queryKey: ['campaign'] });
    void queryClient.invalidateQueries({ queryKey: ['campaigns'] });
  };

  const add = useMutation({
    mutationFn: (lines: string[]) => optOutsApi.add(lines),
    onSuccess: result => {
      toast.success(t('exclusions.added', { added: result.added, already: result.already }));
      setInvalid(result.invalid);
      setText('');
      refresh();
    },
    onError: err => toast.error(errorMessage(t, err)),
  });

  const remove = useMutation({
    mutationFn: (phone: string) => optOutsApi.remove(formatPhone(phone)),
    onSuccess: () => {
      toast.success(t('exclusions.removed'));
      refresh();
    },
    onError: err => toast.error(errorMessage(t, err)),
  });

  const lines = splitPhoneLines(text);

  return (
    <div className="campaign-product-page campaigns-page">
      <PageHeader title={t('exclusions.title')} subtitle={t('exclusions.subtitle')} />

      <section className="campaign-card">
        <label htmlFor="optout-numbers">{t('exclusions.addLabel')}</label>
        <textarea
          id="optout-numbers"
          rows={4}
          value={text}
          onChange={e => setText(e.target.value)}
          placeholder={t('exclusions.addPlaceholder')}
          disabled={add.isPending}
        />
        {invalid.length > 0 && <p className="error-text">{t('exclusions.invalid', { list: invalid.join(', ') })}</p>}
        <div className="step-actions">
          <button
            type="button"
            className="btn-primary"
            disabled={lines.length === 0 || add.isPending}
            onClick={() => add.mutate(lines)}
          >
            {add.isPending ? <Loader2 className="animate-spin" size={16} aria-hidden="true" /> : <Plus size={16} aria-hidden="true" />}
            {t('exclusions.add')}
          </button>
        </div>
      </section>

      <section className="campaign-card">
        <input
          type="search"
          className="contact-search"
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder={t('common.search')}
          aria-label={t('common.search')}
        />

        {listQuery.isLoading && <ScreenStatus kind="loading" title={t('common.loading')} />}
        {listQuery.isError && <p className="error-text">{errorMessage(t, listQuery.error)}</p>}
        {listQuery.data && (
          <>
            <p className="recipients-count">{t('exclusions.total', { count: listQuery.data.total })}</p>
            {listQuery.data.items.length === 0 ? (
              <ScreenStatus kind="empty" icon={<Ban size={36} aria-hidden="true" />} title={t('exclusions.empty')} />
            ) : (
              <ul className="optout-list">
                {listQuery.data.items.map(item => (
                  <li key={item.phone}>
                    <span className="mono">{formatPhone(item.phone)}</span>
                    <span className="hint">{t('exclusions.addedOn', { date: formatDate(item.createdAt, i18n.language) })}</span>
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={remove.isPending}
                      onClick={() => {
                        if (window.confirm(t('exclusions.removeConfirm', { phone: formatPhone(item.phone) }))) {
                          remove.mutate(item.phone);
                        }
                      }}
                    >
                      <Trash2 size={16} aria-hidden="true" /> {t('exclusions.remove')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <Pager page={page} pageSize={PAGE_SIZE} total={listQuery.data.total} onChange={setPage} />
          </>
        )}
      </section>
    </div>
  );
}
