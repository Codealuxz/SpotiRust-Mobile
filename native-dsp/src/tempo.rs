//! Tempo d'un titre, mesuré sur ses échantillons (transition.rs du bureau, ici sur le fichier au lieu du direct).

use std::f32::consts::TAU;

const TEMPO_HOP_SECONDS: f32 = 0.005;
const TEMPO_WINDOW_SECONDS: f32 = 8.0;
const TEMPO_INTERVAL_SECONDS: f32 = 2.0;
const TEMPO_LOWPASS_HZ: f32 = 200.0;
const TEMPO_BPM_RANGE: (f32, f32) = (70.0, 180.0);
const TEMPO_SILENCE: f32 = 1e-9;
const MIN_CONFIDENCE: f32 = 0.25;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Tempo {
    pub bpm: f32,
    /// Netteté de la pulsation, de 0 (aucune) à 1 (parfaitement régulière).
    pub confidence: f32,
}

fn one_pole(frequency: f32, sample_rate: f32) -> f32 {
    1.0 - (-TAU * frequency / sample_rate).exp()
}

/// Médiane des estimations assez nettes de l'extrait, ou rien si la pulsation n'est pas franche.
pub fn measure(samples: &[f32], sample_rate: f32) -> Option<f32> {
    let mut tracker = TempoTracker::new(sample_rate);
    let mut found = Vec::new();
    for sample in samples {
        if tracker.feed(*sample) {
            found.extend(tracker.latest.filter(|tempo| tempo.confidence >= MIN_CONFIDENCE).map(|tempo| tempo.bpm));
        }
    }
    found.sort_by(f32::total_cmp);
    found.get(found.len() / 2).copied()
}

struct TempoTracker {
    hop: usize,
    hop_rate: f32,
    counted: usize,
    energy: f32,
    previous: f32,
    low: f32,
    coefficient: f32,
    envelope: Vec<f32>,
    // Copie de l'enveloppe remise dans l'ordre du temps : la corrélation la parcourt sans modulo.
    unrolled: Vec<f32>,
    head: usize,
    filled: usize,
    since_estimate: usize,
    interval: usize,
    latest: Option<Tempo>,
}

impl TempoTracker {
    fn new(sample_rate: f32) -> Self {
        let hop = ((TEMPO_HOP_SECONDS * sample_rate) as usize).max(1);
        let hop_rate = sample_rate / hop as f32;
        Self {
            hop,
            hop_rate,
            counted: 0,
            energy: 0.0,
            previous: 0.0,
            low: 0.0,
            coefficient: one_pole(TEMPO_LOWPASS_HZ, sample_rate),
            envelope: vec![0.0; ((TEMPO_WINDOW_SECONDS * hop_rate) as usize).max(4)],
            unrolled: vec![0.0; ((TEMPO_WINDOW_SECONDS * hop_rate) as usize).max(4)],
            head: 0,
            filled: 0,
            since_estimate: 0,
            interval: ((TEMPO_INTERVAL_SECONDS * hop_rate) as usize).max(1),
            latest: None,
        }
    }

    fn feed(&mut self, sample: f32) -> bool {
        self.low += self.coefficient * (sample - self.low);
        self.energy += self.low * self.low;
        self.counted += 1;
        if self.counted < self.hop {
            return false;
        }
        let level = (self.energy / self.hop as f32).sqrt();
        let rise = (level - self.previous).max(0.0);
        self.previous = level;
        self.energy = 0.0;
        self.counted = 0;
        self.envelope[self.head] = rise;
        self.head = (self.head + 1) % self.envelope.len();
        self.filled = (self.filled + 1).min(self.envelope.len());
        self.since_estimate += 1;
        if self.since_estimate >= self.interval && self.filled == self.envelope.len() {
            self.since_estimate = 0;
            let (recent, older) = self.envelope.split_at(self.head);
            self.unrolled[..older.len()].copy_from_slice(older);
            self.unrolled[older.len()..].copy_from_slice(recent);
            self.latest = self.estimate();
            return true;
        }
        false
    }

    fn correlation(&self, lag: usize) -> f32 {
        self.unrolled[lag..].iter().zip(&self.unrolled).map(|(late, early)| late * early).sum()
    }

    fn estimate(&self) -> Option<Tempo> {
        let power = self.correlation(0);
        if power < TEMPO_SILENCE {
            return None;
        }
        let shortest = (self.hop_rate * 60.0 / TEMPO_BPM_RANGE.1) as usize;
        let longest = ((self.hop_rate * 60.0 / TEMPO_BPM_RANGE.0) as usize).min(self.envelope.len() / 2);
        let (mut best_lag, mut best) = (0, 0.0);
        for lag in shortest.max(2)..=longest {
            let value = self.correlation(lag);
            if value > best {
                (best_lag, best) = (lag, value);
            }
        }
        if best_lag == 0 {
            return None;
        }
        // Le vrai maximum tombe entre deux décalages entiers : une parabole par ses voisins l'approche.
        let (before, after) = (self.correlation(best_lag - 1), self.correlation(best_lag + 1));
        let curve = before - 2.0 * best + after;
        let offset = if curve < 0.0 { (0.5 * (before - after) / curve).clamp(-0.5, 0.5) } else { 0.0 };
        let bpm = 60.0 * self.hop_rate / (best_lag as f32 + offset);
        Some(Tempo { bpm, confidence: (best / power).clamp(0.0, 1.0) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f32 = 48_000.0;

    fn pulse(bpm: f32) -> Vec<f32> {
        let period = (RATE * 60.0 / bpm) as usize;
        (0..RATE as usize * 14)
            .map(|frame| {
                let phase = frame % period;
                if phase < 2_400 { (TAU * 60.0 * phase as f32 / RATE).sin() * (1.0 - phase as f32 / 2_400.0) } else { 0.0 }
            })
            .collect()
    }

    #[test]
    fn a_regular_pulse_gives_its_tempo() {
        for bpm in [90.0, 120.0, 140.0] {
            let found = measure(&pulse(bpm), RATE).expect("pulsation régulière");
            assert!((found - bpm).abs() < bpm * 0.02, "{bpm} BPM mesuré à {found}");
        }
    }

    #[test]
    fn silence_and_short_clips_have_no_tempo() {
        assert_eq!(measure(&vec![0.0; RATE as usize * 14], RATE), None);
        assert_eq!(measure(&pulse(120.0)[..1_000], RATE), None);
        assert_eq!(measure(&[], RATE), None);
    }
}
