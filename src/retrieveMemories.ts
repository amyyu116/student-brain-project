import dotenv from "dotenv";
import { createClient, SupabaseClient } from "@supabase/supabase-js";

dotenv.config();

const SUPABASE_URL =
    process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const SUPABASE_KEY =
    process.env.SUPABASE_KEY ??
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
    process.env.SUPABASE_ANON_KEY ??
    process.env.SUPABASE_KEY;

const supabase: SupabaseClient = createClient(SUPABASE_URL ?? "", SUPABASE_KEY ?? "");

export type InputContext = {
    emotionalTone?: string;
    imageInterpretation?: string;
    queryEmbedding?: number[]; // optional embedding for semantic match (not used in PoC)
    topK?: number;
};

export type SceneInput = {
    scenario_assessment: {
        scenario_present: boolean;
        confidence?: 'low' | 'medium' | 'high' | string;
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

const toneToCategory: Record<string, string> = {
    frustrated: 'frustration',
    excited: 'event',
    humorous: 'humor_trend',
    sad: 'social_dynamics',
    angry: 'admin_action',
    happy: 'tradition',
    embarrassed: 'social_dynamics',
    neutral: 'campus_culture',
};

export async function retrieveMemories(scene: SceneInput): Promise<TopicMemory[]> {
    const topK = scene.topK ?? 5;

    // Determine primary signals
    const emotion = (scene.reaction_snapshot?.internal_emotion ?? '').toLowerCase().trim();
    const actor = (scene.scene_understanding?.key_actor ?? '').trim();
    const description = (scene.scene_understanding?.scenario_description ?? '').trim();
    const elements = (scene.scene_understanding?.observable_elements ?? []).map((s) => s.toLowerCase());

    // Base category from emotion
    let category = toneToCategory[emotion] ?? 'campus_culture';

    // If observable cues indicate joking / pointing / smiles, prefer humor_trend
    if (elements.includes('smiles') || elements.includes('pointing gesture') || elements.includes('pointing')) {
        // If embarrassed but others are smiling/pointing, this often maps to social dynamics or humor
        if (emotion === 'embarrassed') category = 'humor_trend';
        else if (category === 'campus_culture') category = 'humor_trend';
    }

    // If scenario not present, fall back to campus culture
    if (!scene.scenario_assessment?.scenario_present) {
        category = 'campus_culture';
    }

    // 1) Try to fetch candidate topics in the preferred category
    const { data: categoryTopics, error: catErr } = await supabase
        .from('topics')
        .select('id, name, summary, category, description')
        .eq('category', category)
        .limit(200);

    if (catErr) {
        throw new Error(`Failed to fetch category topics: ${catErr.message}`);
    }

    let candidates = (categoryTopics ?? []) as Array<any>;

    // 2) If no category candidates, search by actor or description tokens (case-insensitive)
    if (candidates.length === 0 && (actor || description)) {
        const results: Array<any> = [];

        if (actor) {
            const { data: byActor, error: actorErr } = await supabase
                .from('topics')
                .select('id, name, summary, category, description')
                .ilike('name', `%${actor}%`)
                .limit(200);
            if (actorErr) throw new Error(`Failed to search topics by actor: ${actorErr.message}`);
            if (byActor?.length) results.push(...byActor);
        }

        if (description) {
            const { data: byDesc, error: descErr } = await supabase
                .from('topics')
                .select('id, name, summary, category, description')
                .ilike('description', `%${description}%`)
                .limit(200);
            if (descErr) throw new Error(`Failed to search topics by description: ${descErr.message}`);
            if (byDesc?.length) results.push(...byDesc);
        }

        // deduplicate by id
        const seen = new Set<number>();
        candidates = results.filter((r) => {
            if (!r || !r.id) return false;
            if (seen.has(r.id)) return false;
            seen.add(r.id);
            return true;
        });
    }

    // 3) If still empty, fall back to top importance global topics
    if (candidates.length === 0) {
        const { data: topMetrics, error: metricsErr } = await supabase
            .from('topic_metrics')
            .select('topic_id, importance_score')
            .order('importance_score', { ascending: false })
            .limit(200);
        if (metricsErr) throw new Error(`Failed to fetch metrics fallback: ${metricsErr.message}`);

        const metricIds = (topMetrics ?? []).map((m: any) => m.topic_id);
        const { data: topicsById } = await supabase
            .from('topics')
            .select('id, name, summary, category, description')
            .in('id', metricIds)
            .limit(200);

        candidates = (topicsById ?? []) as Array<any>;
    }

    // Limit candidates for metrics fetch
    const candidateIds = [...new Set(candidates.map((t) => t.id))].slice(0, 200);

    // 4) Fetch metrics for candidates
    const { data: metricsData, error: metricsError } = await supabase
        .from('topic_metrics')
        .select('topic_id, importance_score, recency_score, engagement_score')
        .in('topic_id', candidateIds);

    if (metricsError) {
        throw new Error(`Failed to fetch topic metrics: ${metricsError.message}`);
    }

    const metricsById: Record<number, any> = {};
    (metricsData ?? []).forEach((m: any) => (metricsById[m.topic_id] = m));

    // 5) Score candidates with heuristic that favors category match and keyword match
    const scored: TopicMemory[] = candidates.map((t: any) => {
        const m = metricsById[t.id] ?? {};
        const importance = Number(m.importance_score ?? 0);
        const recency = Number(m.recency_score ?? 0);
        const engagement = Number(m.engagement_score ?? 0);

        // keyword match boost: actor presence in name/description/summary
        const text = `${t.name ?? ''} ${t.description ?? ''} ${t.summary ?? ''}`.toLowerCase();
        let keywordBoost = 0;
        if (actor && text.includes(actor.toLowerCase())) keywordBoost += 1.0;
        // small boost for description overlap
        if (description) {
            const descTokens = description
                .toLowerCase()
                .split(/\W+/)
                .filter(Boolean)
                .slice(0, 10);
            const matches = descTokens.filter((tk) => text.includes(tk));
            keywordBoost += Math.min(0.5, matches.length * 0.05);
        }

        // humor signal boost if observable cues indicate humor
        let humorBoost = 0;
        if (elements.includes('smiles') || elements.includes('laughter') || elements.includes('pointing')) {
            if (t.category === 'humor_trend') humorBoost = 0.5;
        }

        // category match multiplier
        const categoryMatch = t.category === category ? 1.0 : 0.6;

        const score = (importance * 1.0 + recency * 0.2 + engagement * 0.1) * categoryMatch + keywordBoost + humorBoost;

        return {
            id: t.id,
            name: t.name,
            summary: t.summary ?? '',
            category: t.category ?? '',
            description: t.description ?? '',
            score,
        };
    });

    scored.sort((a, b) => b.score - a.score);

    return scored.slice(0, topK);
}

export default retrieveMemories;
