import dotenv from "dotenv";
import { createClient, SupabaseClient } from "@supabase/supabase-js";

dotenv.config();

const SUPABASE_URL =
    process.env.SUPABASE_URL ??
    process.env.NEXT_PUBLIC_SUPABASE_URL ??
    process.env.SUPABASE_URL;
const SUPABASE_KEY =
    process.env.SUPABASE_KEY ??
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
    process.env.SUPABASE_ANON_KEY ??
    process.env.SUPABASE_KEY;

const supabase: SupabaseClient = createClient(
    SUPABASE_URL ?? "",
    SUPABASE_KEY ?? "",
);

export type InputContext = {
    emotionalTone?: string;
    imageInterpretation?: string;
    queryEmbedding?: number[]; // optional embedding for semantic match (not used in PoC)
    topK?: number;
};

export type SceneInput = {
    scenario_assessment: {
        scenario_present: boolean;
        confidence?: "low" | "medium" | "high" | string;
        reasoning?: string;
    };
    scene_understanding: {
        scenario_description?: string;
        observable_elements?: string[];
        key_actor?: string;
    };
    reaction_snapshot?: {
        internal_emotion?: string;
        thought_direction?: string;
        reaction_intensity?: string;
    };
    topK?: number;
};

export type TopicMemory = {
    id: number;
    name: string;
    summary: string;
    category: string;
    description?: string;
    score: number;
};

export type CandidateTopic = TopicMemory & {
    memory_type_id?: number;
    safe_anchors?: string[];
    sensitivity_flags?: string[];
    example_posts?: string[];
    embedding?: number[] | null;
    // metric fields used for ranking
    importance_score?: number;
    recency_score?: number;
    engagement_score?: number;
    emotion_metadata?: any;
    // optional fields that may appear in DB rows
    last_seen?: string;
    first_seen?: string;
    social_engagement?: { reposts?: number; likes?: number; comments?: number };
    humor_potential?: any;
    recurrence_pattern?: string;
    mentions?: number;
    recent_usage_count?: number;
    seasonal_peak_day?: number;
};

const toneToCategory: Record<string, string> = {
    frustrated: "frustration",
    excited: "event",
    humorous: "humor_trend",
    sad: "social_dynamics",
    angry: "admin_action",
    happy: "tradition",
    embarrassed: "social_dynamics",
    neutral: "campus_culture",
};

export const DEFAULT_MEMORY_BALANCE = { shortTerm: 0.6, longTerm: 0.4 };

async function fetchCandidatesByMemoryType(
    memoryTypeId: number,
    limit = 200,
): Promise<CandidateTopic[]> {
    // 1) get topic ids for the memory type
    const { data: mappings, error: mapErr } = await supabase
        .from("topic_memory_mappings")
        .select("topic_id")
        .eq("memory_type_id", memoryTypeId)
        .limit(1000);

    if (mapErr) throw new Error(`Failed to fetch mappings: ${mapErr.message}`);

    const ids = (mappings ?? []).map((m: any) => m.topic_id).filter(Boolean);
    if (!ids.length) return [];

    // 2) fetch topic records
    const { data: topics, error: topicsErr } = await supabase
        .from("topics")
        .select(
            "id, name, summary, category, description, safe_anchors, sensitivity_flags, example_posts, embedding",
        )
        .in("id", ids)
        .limit(limit);

    if (topicsErr)
        throw new Error(`Failed to fetch topics: ${topicsErr.message}`);

    const topicIds = (topics ?? []).map((t: any) => t.id);

    // 3) fetch metrics for those topics
    const { data: metrics, error: metricsErr } = await supabase
        .from("topic_metrics")
        .select(
            "topic_id, importance_score, recency_score, engagement_score, emotion_metadata",
        )
        .in("topic_id", topicIds);

    if (metricsErr)
        throw new Error(`Failed to fetch topic metrics: ${metricsErr.message}`);

    const metricsById: Record<number, any> = {};
    (metrics ?? []).forEach((m: any) => (metricsById[m.topic_id] = m));

    // 4) assemble CandidateTopic objects
    const candidates: CandidateTopic[] = (topics ?? []).map((t: any) => {
        const m = metricsById[t.id] ?? {};
        return {
            id: t.id,
            name: t.name,
            summary: t.summary ?? "",
            category: t.category ?? "",
            description: t.description ?? "",
            safe_anchors: t.safe_anchors ?? [],
            sensitivity_flags: t.sensitivity_flags ?? [],
            example_posts: t.example_posts ?? [],
            embedding: t.embedding ?? null,
            memory_type_id: memoryTypeId,
            importance_score: Number(m.importance_score ?? 0),
            recency_score: Number(m.recency_score ?? 0),
            engagement_score: Number(m.engagement_score ?? 0),
            emotion_metadata: m.emotion_metadata ?? null,
            score: 0,
        } as CandidateTopic;
    });

    return candidates;
}

export async function fetchShortTermCandidates(
    limit = 200,
): Promise<CandidateTopic[]> {
    // memory_type_id == 1 (short-term)
    return fetchCandidatesByMemoryType(1, limit);
}

export async function fetchLongTermCandidates(
    limit = 200,
): Promise<CandidateTopic[]> {
    // memory_type_id == 2 (long-term)
    return fetchCandidatesByMemoryType(2, limit);
}

export type ScoringContext = {
    now?: Date;
    current_emotion?: string | number;
    current_context_embedding?: number[] | null;
    season_width_days?: number;
    // decay constants override
    tau_recency_days?: number;
    tau_viral_days?: number;
};

export function computeMemoryScore(memory: any, ctx: ScoringContext = {}): { score: number; breakdown: any } {
    const now = ctx.now ?? new Date();
    const tauRecency = ctx.tau_recency_days ?? 3; // days
    const tauViral = ctx.tau_viral_days ?? 4; // days

    // helper: days between
    const daysSince = (ts?: string | number | Date) => {
        if (!ts) return undefined;
        const then = new Date(ts);
        const diff = Math.max(0, now.getTime() - then.getTime());
        return diff / (1000 * 60 * 60 * 24);
    };

    const tDays = daysSince(memory.timestamp);

    // 3.1 Recency
    let recency = 0;
    if (typeof memory.recency_score === 'number' && memory.timestamp === undefined) {
        recency = Math.max(0, Math.min(1, memory.recency_score));
    } else if (typeof tDays === 'number') {
        recency = Math.exp(-tDays / tauRecency);
    }

    // 3.2 Viral momentum
    let engagementVal = 0;
    if (memory.social_engagement) {
        const r = Number(memory.social_engagement.reposts ?? 0);
        const l = Number(memory.social_engagement.likes ?? 0);
        const c = Number(memory.social_engagement.comments ?? 0);
        engagementVal = 0.5 * r + 0.3 * l + 0.2 * c;
    } else if (typeof memory.engagement_score === 'number') {
        engagementVal = memory.engagement_score;
    }
    const viralMomentum = engagementVal * Math.exp(-(typeof tDays === 'number' ? tDays : 0) / tauViral);

    // 3.3 Seasonal relevance
    let seasonal = 0;
    const seasonWidth = ctx.season_width_days ?? 10;
    if (typeof memory.seasonal_peak_day === 'number') {
        const start = new Date(now.getFullYear(), 0, 0);
        const diff = Math.floor((now.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
        const peak = memory.seasonal_peak_day;
        const raw = Math.abs(diff - peak);
        const daysFrom = Math.min(raw, 365 - raw);
        seasonal = Math.exp(-Math.pow(daysFrom / seasonWidth, 2));
    } else if (memory.recurrence_pattern === 'annual') {
        seasonal = 0.6; // soft default when tagged as recurring annually
    }

    // 3.4 Emotional match
    let emotionalMatch = 0;
    if (typeof ctx.current_emotion === 'number' && typeof memory.emotional_intensity === 'number') {
        emotionalMatch = 1 - Math.abs(ctx.current_emotion - memory.emotional_intensity);
        emotionalMatch = Math.max(0, emotionalMatch);
    } else if (typeof ctx.current_emotion === 'string' && typeof memory.emotional_intensity === 'string') {
        emotionalMatch = ctx.current_emotion === memory.emotional_intensity ? 1 : 0;
    }

    // 3.5 Humor potential
    let humor = 0;
    if (memory.humor_potential && typeof memory.humor_potential === 'object') {
        humor = 0.4 * (memory.humor_potential.absurdity ?? 0) + 0.3 * (memory.humor_potential.relatability ?? 0) + 0.2 * (memory.humor_potential.irony ?? 0) + 0.1 * (memory.humor_potential.exaggeration ?? 0);
    } else if (typeof memory.humor_potential === 'number') {
        humor = memory.humor_potential;
    }

    // 3.6 Importance
    const importance = Math.max(0, Math.min(1, Number(memory.importance ?? 0)));

    // 3.7 Context similarity (cosine)
    let contextSimilarity = 0;
    if (Array.isArray(ctx.current_context_embedding) && Array.isArray(memory.embedding)) {
        const a = ctx.current_context_embedding;
        const b = memory.embedding;
        const dot = a.reduce((s: number, v: number, i: number) => s + (v * (b[i] ?? 0)), 0);
        const na = Math.sqrt(a.reduce((s: number, v: number) => s + v * v, 0));
        const nb = Math.sqrt(b.reduce((s: number, v: number) => s + v * v, 0));
        if (na > 0 && nb > 0) contextSimilarity = dot / (na * nb);
    }

    // Optional boosts
    const trendBoost = Math.log((Number(memory.mentions ?? 0)) + 1);
    const novelty = 1 / (1 + Number(memory.recent_usage_count ?? 0));

    // Base weights
    let weights: any = {
        recency: 0.20,
        viral: 0.20,
        seasonal: 0.15,
        emotion: 0.15,
        humor: 0.15,
        importance: 0.10,
        context: 0.05,
    };

    // Memory type modifiers
    const cat = (memory.category || '').toString().toLowerCase();
    if (cat.includes('viral') || cat === 'viral_event') {
        // viral: fast rise/fall; multiply final by viral decay curve
        // keep weights but we will apply multiplicative viral curve below
    } else if (cat.includes('season') || cat === 'seasonal') {
        weights.recency = 0.05;
        weights.seasonal = 0.35;
    } else if (cat.includes('evergreen') || cat === 'evergreen') {
        weights.recency = 0.05;
        weights.humor = 0.30;
        weights.context = 0.30;
        weights.importance = 0.20;
    }

    // Compute weighted sum
    const weightedSum = (weights.recency * recency) + (weights.viral * viralMomentum) + (weights.seasonal * seasonal) + (weights.emotion * emotionalMatch) + (weights.humor * humor) + (weights.importance * importance) + (weights.context * contextSimilarity);

    // Apply viral curve multiplier if viral
    let finalBase = weightedSum;
    if (cat.includes('viral') || cat === 'viral_event') {
        const viralCurve = Math.exp(-((typeof tDays === 'number' ? tDays : 0) / 4));
        finalBase = finalBase * viralCurve;
    }

    // incorporate small trend boost (kept modest)
    const finalWithTrend = finalBase + 0.05 * trendBoost;

    const finalScore = novelty * finalWithTrend;

    return {
        score: Number(finalScore),
        breakdown: {
            recency,
            viralMomentum,
            seasonal,
            emotionalMatch,
            humor,
            importance,
            contextSimilarity,
            weights,
            trendBoost,
            novelty,
            finalBase,
            finalWithTrend,
        },
    };
}

export async function retrieveMemories(
    scene: SceneInput,
    balance = DEFAULT_MEMORY_BALANCE,
): Promise<TopicMemory[]> {
    const topK = scene.topK ?? 5;

    // Determine primary signals
    const emotion = (scene.reaction_snapshot?.internal_emotion ?? "")
        .toLowerCase()
        .trim();
    const actor = (scene.scene_understanding?.key_actor ?? "").trim();
    const description = (
        scene.scene_understanding?.scenario_description ?? ""
    ).trim();
    const elements = (scene.scene_understanding?.observable_elements ?? []).map(
        (s) => s.toLowerCase(),
    );

    // Base category from emotion
    let category = toneToCategory[emotion] ?? "campus_culture";

    // If observable cues indicate joking / pointing / smiles, prefer humor_trend
    if (
        elements.includes("smiles") ||
        elements.includes("pointing gesture") ||
        elements.includes("pointing")
    ) {
        if (emotion === "embarrassed") category = "humor_trend";
        else if (category === "campus_culture") category = "humor_trend";
    }

    if (!scene.scenario_assessment?.scenario_present)
        category = "campus_culture";

    // allocate topK across memory types according to balance
    const shortAlloc = Math.max(1, Math.round(topK * balance.shortTerm));
    const longAlloc = Math.max(0, topK - shortAlloc);

    const [shortCandidates, longCandidates] = await Promise.all([
        fetchShortTermCandidates(Math.max(200, shortAlloc * 4)),
        fetchLongTermCandidates(Math.max(200, longAlloc * 4)),
    ]);

    function scoreCandidate(t: CandidateTopic): CandidateTopic {
        // Build minimal memory object for the scoring function. Use available metric fields
        const memoryForScoring: any = {
            timestamp: t["last_seen"] ?? t["first_seen"] ?? undefined,
            category: t.category ?? undefined,
            emotional_intensity: t.emotion_metadata ?? undefined,
            social_engagement: t["social_engagement"] ?? {
                reposts: 0,
                likes: Number(t.engagement_score ?? 0),
                comments: 0,
            },
            humor_potential: t["humor_potential"] ?? undefined,
            importance: Number(t.importance_score ?? 0),
            recurrence_pattern: t["recurrence_pattern"] ?? undefined,
            embedding: t.embedding ?? undefined,
            mentions: t["mentions"] ?? 0,
            recent_usage_count: t["recent_usage_count"] ?? 0,
        };

        const scoringContext = {
            now: new Date(),
            current_emotion: emotion || undefined,
            current_context_embedding: undefined,
            season_width_days: 7,
        };

        const result = computeMemoryScore(memoryForScoring, scoringContext);
        t.score = result.score;
        return t;
    }

    const scoredShort = shortCandidates
        .map(scoreCandidate)
        .sort((a, b) => b.score - a.score);
    const scoredLong = longCandidates
        .map(scoreCandidate)
        .sort((a, b) => b.score - a.score);

    const selected: CandidateTopic[] = [];
    selected.push(...scoredShort.slice(0, shortAlloc));
    if (longAlloc > 0) selected.push(...scoredLong.slice(0, longAlloc));

    if (selected.length < topK) {
        const needed = topK - selected.length;
        const remaining = [
            ...scoredShort.slice(shortAlloc),
            ...scoredLong.slice(longAlloc),
        ];
        remaining.sort((a, b) => b.score - a.score);
        selected.push(...remaining.slice(0, needed));
    }

    selected.sort((a, b) => b.score - a.score);

    return selected.slice(0, topK).map((t) => ({
        id: t.id,
        name: t.name,
        summary: t.summary ?? "",
        category: t.category ?? "",
        description: t.description ?? "",
        score: t.score ?? 0,
    }));
}

export default retrieveMemories;
