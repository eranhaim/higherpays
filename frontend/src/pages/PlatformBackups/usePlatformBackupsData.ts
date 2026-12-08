import { useMutation, useQuery } from '@tanstack/react-query';
import { platformApi, type PlatformBackup } from '../../api/endpoints';
import { useAuthStore } from '../../store/auth';
import { toast } from '../../lib/toast';

export interface UsePlatformBackupsDataResult {
  isPlatformAdmin: boolean;
  requiresTwoFactor: boolean;
  backups: PlatformBackup[];
  isLoading: boolean;
  isError: boolean;
  download: (name: string) => void;
  downloadingName: string | null;
}

export function usePlatformBackupsData(): UsePlatformBackupsDataResult {
  const user = useAuthStore((state) => state.user);
  const isPlatformAdmin = Boolean(user?.isPlatformAdmin);
  const requiresTwoFactor = isPlatformAdmin && !user?.twoFactorEnabled;

  const backups = useQuery({
    queryKey: ['platform-backups'],
    queryFn: () => platformApi.listBackups(),
    enabled: isPlatformAdmin && !requiresTwoFactor,
  });
  // The storage link answers with Content-Disposition: attachment, so
  // navigating to it starts the download and leaves this page in place.
  const download = useMutation({
    mutationFn: (name: string) => platformApi.backupDownloadUrl(name),
    onSuccess: ({ url }) => window.location.assign(url),
    onError: () => toast('Could not start the download. Try again.'),
  });

  return {
    isPlatformAdmin,
    requiresTwoFactor,
    backups: backups.data?.backups ?? [],
    isLoading: backups.isLoading,
    isError: backups.isError,
    download: (name) => download.mutate(name),
    downloadingName: download.isPending ? download.variables : null,
  };
}
