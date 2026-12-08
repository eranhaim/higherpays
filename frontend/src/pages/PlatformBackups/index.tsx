import { Link } from 'react-router-dom';
import { PageHeader, DataTable, DateCell, EmptyState, type Column } from '../../components/ui';
import type { PlatformBackup } from '../../api/endpoints';
import { usePlatformBackupsData } from './usePlatformBackupsData';

const formatMegabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** Full database dumps for HigherPays operators, kept in object storage. */
export default function PlatformBackupsPage() {
  const { isPlatformAdmin, requiresTwoFactor, backups, isLoading, isError, download, downloadingName } = usePlatformBackupsData();

  const columns: Column<PlatformBackup>[] = [
    { key: 'createdAt', header: 'Taken', render: (b) => <DateCell ts={b.createdAt} /> },
    { key: 'name', header: 'File', render: (b) => <span className="mono">{b.name}</span> },
    { key: 'size', header: 'Size', align: 'right', render: (b) => <span className="mono">{formatMegabytes(b.size)}</span> },
    {
      key: 'download', header: 'Download', hideHeader: true, align: 'right',
      render: (b) => (
        <button className="btn ghost" disabled={downloadingName !== null} onClick={() => download(b.name)}>
          {downloadingName === b.name ? 'Preparing…' : 'Download'}
        </button>
      ),
    },
  ];

  if (!isPlatformAdmin) {
    return (
      <div className="page">
        <div className="card">
          <EmptyState title="This page is for HigherPays operators." hint="Your account is not a platform admin." />
        </div>
      </div>
    );
  }
  if (requiresTwoFactor) {
    return (
      <div className="page">
        <div className="card">
          <EmptyState
            title="Two-factor authentication is required."
            hint="Protect your platform-admin account before downloading the database."
            action={<Link className="btn" to="/settings?tab=account">Enable 2FA</Link>}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        title="Database backups"
        actions={<Link className="btn ghost" to="/platform">Back to Platform</Link>}
      />

      <div className="section">
        <p className="sub">
          A full copy of the database is taken every day at 03:15 UTC and kept in Vultr Object Storage.
          Each file is a PostgreSQL custom-format dump of every agency. A download link works for 10 minutes.
        </p>
        <p className="sub">
          To restore, use PostgreSQL 16 or newer: <span className="mono">pg_restore --no-owner --dbname &lt;database&gt; &lt;file&gt;</span>
        </p>
      </div>

      <DataTable
        columns={columns}
        rows={backups}
        rowKey={(b) => b.name}
        isLoading={isLoading}
        emptyTitle={isError ? 'Could not load the backups.' : 'No backups yet.'}
        emptyHint={isError ? 'Try again in a moment.' : 'The first one is taken tonight at 03:15 UTC.'}
      />
    </div>
  );
}
