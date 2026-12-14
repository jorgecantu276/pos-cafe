export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    if (process.env.NODE_ENV !== 'production' || process.env.NEXT_PHASE === 'phase-production-build') return;
    if (process.env.POS_BACKUP_DIR) {
      const { startBusinessBackupScheduler } = await import('./lib/business-backup-server');
      startBusinessBackupScheduler();
    }
    if (process.env.POS_CLIP_TOKEN) {
      const { startClipReconciler, startReconcilerSafely } = await import('./lib/clip-reconcile-startup');
      await startReconcilerSafely(async () => startClipReconciler());
    }
  }
}
