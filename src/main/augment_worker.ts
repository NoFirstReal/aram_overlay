// Worker off the main process for matching augment icons against a screenshot (see src/main/augment_scan.ts).
import { parentPort, workerData } from 'node:worker_threads';
import { matchCandidates, type Gray, type Match, type Region, type Template } from '../shared/match';

interface JobRGB { r: Float32Array; g: Float32Array; b: Float32Array }
interface Job { img: { width: number; height: number; data: Float32Array; rgb?: JobRGB }; templates: Template[]; region: Region; minScore: number }

const job = workerData as Job;
const img: Gray = { width: job.img.width, height: job.img.height, data: job.img.data, rgb: job.img.rgb };
const started = Date.now();
const matches: Match[] = matchCandidates(img, job.templates, job.region, 4);
parentPort?.postMessage({ matches: matches.filter(m => m.score >= job.minScore), ms: Date.now() - started });
