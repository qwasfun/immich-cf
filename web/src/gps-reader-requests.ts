import type { GpsJob, GpsPlan } from '../../src/gps-job-info';

interface GpsView {
  setJob: (job: GpsJob | null) => void;
  setPlan: (plan: GpsPlan | null) => void;
  setError: (error: string) => void;
  setLoading: (loading: boolean) => void;
}

// A job snapshot can arrive before its preview. Commit them together only if
// no newer read or task command has superseded them.
export function gpsReaderRequests({ setJob, setPlan, setError, setLoading }: GpsView) {
  let version = 0;
  function invalidate() {
    version++;
  }

  function beginCommand() {
    invalidate();
    setLoading(false);
    setPlan(null);
    setError('');
  }

  async function load(job: Promise<GpsJob | null>, plan: Promise<GpsPlan>) {
    const current = ++version;
    setLoading(true);
    setError('');
    const [latest, preview] = await Promise.allSettled([job, plan]);
    if (current !== version) return;
    if (latest.status === 'fulfilled') setJob(latest.value);
    setPlan(preview.status === 'fulfilled' ? preview.value : null);
    const errors = [latest, preview].flatMap((result) =>
      result.status === 'rejected' ? [(result.reason as Error).message] : [],
    );
    if (errors.length) setError([...new Set(errors)].join('；'));
    setLoading(false);
  }

  async function refreshPlan(plan: Promise<GpsPlan>) {
    const current = version;
    const result = await plan;
    if (current === version) setPlan(result);
  }

  return { load, refreshPlan, beginCommand, invalidate };
}
