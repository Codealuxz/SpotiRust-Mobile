//! Un côté d'un enchaînement. Le lecteur a deux platines : chacune porte son propre traitement, réglé sur la même durée,
//! et leur somme donne le fondu. Courbes et filtres repris du Mix du bureau (transition.rs).

use std::f32::consts::{FRAC_PI_2, TAU};
use std::sync::Mutex;

use crate::turntable::{Spin, Turntable};

const BEAT_RANGE: (f32, f32) = (0.3, 1.0);
/// Fenêtre du fondu pendant laquelle les graves passent d'un titre à l'autre : deux basses ensemble font de la bouillie.
const BASS_SWAP_SPAN: (f32, f32) = (0.35, 0.65);
const BASS_SWAP_HZ: (f32, f32) = (20.0, 450.0);
const RISE_HZ: (f32, f32) = (30.0, 5_000.0);
const SINK_HZ: (f32, f32) = (16_000.0, 200.0);
const BRAKE_SECONDS: f32 = 1.1;
const ECHO_START: f32 = 0.45;
const ECHO_FEEDBACK: f32 = 0.55;
const RAMP_SECONDS: f32 = 0.02;
const SECONDS_RANGE: (f32, f32) = (0.05, 30.0);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// Fondu classique : rien que le volume.
    Plain,
    /// Fondu croisé, les graves changent de titre au milieu.
    Blend,
    /// Le titre sortant perd ses graves et s'éloigne dans les aigus.
    Rise,
    /// Le titre sortant s'étouffe, comme derrière une porte.
    Sink,
    /// Le titre sortant s'arrête sur un écho qui s'éteint.
    Echo,
    /// Arrêt de platine, puis le titre entrant arrive d'un coup : pour deux tempos trop éloignés.
    Brake,
}

impl Kind {
    fn from_code(code: u32) -> Self {
        match code {
            1 => Self::Blend,
            2 => Self::Rise,
            3 => Self::Sink,
            4 => Self::Echo,
            5 => Self::Brake,
            _ => Self::Plain,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Side {
    Leaving,
    Entering,
}

#[derive(Clone, Copy)]
struct Plan {
    side: Side,
    kind: Kind,
    total: f32,
    beat: usize,
    elapsed: f32,
}

fn sweep((from, to): (f32, f32), progress: f32) -> f32 {
    from * (to / from).powf(progress.clamp(0.0, 1.0))
}

fn span((from, to): (f32, f32), progress: f32) -> f32 {
    ((progress - from) / (to - from)).clamp(0.0, 1.0)
}

#[derive(Default)]
struct Filter {
    low: [f32; 2],
}

impl Filter {
    fn lowpass(&mut self, input: [f32; 2], coefficient: f32) -> [f32; 2] {
        for (state, sample) in self.low.iter_mut().zip(input) {
            *state += coefficient * (sample - *state);
        }
        self.low
    }

    fn highpass(&mut self, input: [f32; 2], coefficient: f32) -> [f32; 2] {
        let low = self.lowpass(input, coefficient);
        [input[0] - low[0], input[1] - low[1]]
    }
}

pub struct SrDeck {
    sample_rate: f32,
    /// `Some(None)` : retour au son direct.
    pending: Mutex<Option<Option<Plan>>>,
    plan: Option<Plan>,
    filter: Filter,
    echo: Vec<[f32; 2]>,
    echo_head: usize,
    platter: Turntable,
}

impl SrDeck {
    fn new(sample_rate: f32) -> Self {
        Self {
            sample_rate,
            pending: Mutex::new(None),
            plan: None,
            filter: Filter::default(),
            echo: vec![[0.0; 2]; (BEAT_RANGE.1 * sample_rate).max(4.0) as usize],
            echo_head: 0,
            platter: Turntable::new(sample_rate),
        }
    }

    fn request(&self, plan: Option<Plan>) {
        if let Ok(mut slot) = self.pending.lock() {
            *slot = Some(plan);
        }
    }

    fn plan(&self, leaving: bool, code: u32, seconds: f32, beat: f32) -> Plan {
        let kind = Kind::from_code(code);
        let seconds = if seconds.is_finite() { seconds.clamp(SECONDS_RANGE.0, SECONDS_RANGE.1) } else { 1.0 };
        let beat = if beat.is_finite() && beat > 0.0 { beat.clamp(BEAT_RANGE.0, BEAT_RANGE.1) } else { 0.5 };
        let total = if kind == Kind::Brake { seconds.min(BRAKE_SECONDS) } else { seconds };
        Plan {
            side: if leaving { Side::Leaving } else { Side::Entering },
            kind,
            total: (total * self.sample_rate).max(1.0),
            beat: ((beat * self.sample_rate) as usize).clamp(1, self.echo.len()),
            elapsed: 0.0,
        }
    }

    fn adopt(&mut self) {
        let Ok(mut slot) = self.pending.try_lock() else { return };
        let Some(next) = slot.take() else { return };
        drop(slot);
        self.plan = next;
        self.filter = Filter::default();
        self.echo.fill([0.0; 2]);
        self.platter.release();
        if let Some(Plan { side: Side::Leaving, kind: Kind::Brake, total, .. }) = next {
            self.platter.spin(Spin::Down, total / self.sample_rate);
        }
    }

    fn coefficient(&self, frequency: f32) -> f32 {
        1.0 - (-TAU * frequency / self.sample_rate).exp()
    }

    fn frame(&mut self, input: [f32; 2]) -> [f32; 2] {
        let Some(mut plan) = self.plan else { return input };
        let progress = plan.elapsed / plan.total;
        if progress >= 1.0 {
            // Le titre sortant reste muet jusqu'à ce que le lecteur l'arrête ; l'entrant est chez lui.
            if plan.side == Side::Entering {
                self.plan = None;
                return input;
            }
            return [0.0; 2];
        }
        let output = match plan.side {
            Side::Entering => self.enter(plan.kind, input, progress),
            Side::Leaving => self.leave(&plan, input, progress),
        };
        plan.elapsed += 1.0;
        self.plan = Some(plan);
        output.map(|sample| if sample.is_finite() { sample } else { 0.0 })
    }

    fn enter(&mut self, kind: Kind, input: [f32; 2], progress: f32) -> [f32; 2] {
        let gain = (progress * FRAC_PI_2).sin();
        match kind {
            // Le titre entrant attend la fin du freinage, puis arrive d'un coup.
            Kind::Brake => [0.0; 2],
            Kind::Plain => input.map(|sample| sample * gain),
            _ => {
                let cutoff = sweep((BASS_SWAP_HZ.1, BASS_SWAP_HZ.0), span(BASS_SWAP_SPAN, progress));
                let coefficient = self.coefficient(cutoff);
                self.filter.highpass(input, coefficient).map(|sample| sample * gain)
            }
        }
    }

    fn leave(&mut self, plan: &Plan, input: [f32; 2], progress: f32) -> [f32; 2] {
        let gain = (progress * FRAC_PI_2).cos();
        match plan.kind {
            Kind::Plain => input.map(|sample| sample * gain),
            Kind::Brake => self.platter.process(input),
            Kind::Echo => self.step_echo(plan, input, progress),
            Kind::Rise => {
                let coefficient = self.coefficient(sweep(RISE_HZ, progress));
                self.filter.highpass(input, coefficient).map(|sample| sample * gain)
            }
            Kind::Sink => {
                let coefficient = self.coefficient(sweep(SINK_HZ, progress));
                self.filter.lowpass(input, coefficient).map(|sample| sample * gain)
            }
            Kind::Blend => {
                let coefficient = self.coefficient(sweep(BASS_SWAP_HZ, span(BASS_SWAP_SPAN, progress)));
                self.filter.highpass(input, coefficient).map(|sample| sample * gain)
            }
        }
    }

    /// Le dernier temps avant la coupe part dans un écho ; le titre lui-même se tait.
    fn step_echo(&mut self, plan: &Plan, dry: [f32; 2], progress: f32) -> [f32; 2] {
        let cut = ECHO_START * plan.total;
        let ramp = RAMP_SECONDS * self.sample_rate;
        let direct = ((cut - plan.elapsed) / ramp).clamp(0.0, 1.0);
        let send = if plan.elapsed < cut && plan.elapsed >= cut - plan.beat as f32 { 1.0 } else { 0.0 };
        let tail = (1.0 - span((ECHO_START, 1.0), progress)).sqrt();
        let index = self.echo_head % plan.beat;
        let echoed = self.echo[index];
        self.echo[index] = [dry[0] * send + echoed[0] * ECHO_FEEDBACK, dry[1] * send + echoed[1] * ECHO_FEEDBACK];
        self.echo_head = (index + 1) % plan.beat;
        let wet = if plan.elapsed >= cut { tail } else { 0.0 };
        [dry[0] * direct + echoed[0] * wet, dry[1] * direct + echoed[1] * wet]
    }
}

/// # Safety
/// Rien de particulier : renvoie un pointeur à rendre avec `sr_deck_free`.
#[unsafe(no_mangle)]
pub extern "C" fn sr_deck_new(sample_rate: f32) -> *mut SrDeck {
    let rate = if sample_rate.is_finite() && sample_rate > 8_000.0 { sample_rate } else { 48_000.0 };
    Box::into_raw(Box::new(SrDeck::new(rate)))
}

/// # Safety
/// `deck` vient de `sr_deck_new` et n'est plus utilisé ensuite, ni par le fil audio.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sr_deck_free(deck: *mut SrDeck) {
    if !deck.is_null() {
        // SAFETY: créé par Box::into_raw dans sr_deck_new, rendu une seule fois.
        drop(unsafe { Box::from_raw(deck) });
    }
}

/// Prépare un côté de l'enchaînement. `kind` : 0 volume seul, 1 à 5 les enchaînements du Mix.
///
/// # Safety
/// `deck` vient de `sr_deck_new`. Appelable depuis n'importe quel fil.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sr_deck_cross(deck: *mut SrDeck, leaving: u32, kind: u32, seconds: f32, beat_seconds: f32) {
    // SAFETY: garanti par l'appelant ; seul le verrou est touché.
    if let Some(deck) = unsafe { deck.as_ref() } {
        deck.request(Some(deck.plan(leaving != 0, kind, seconds, beat_seconds)));
    }
}

/// Retour au son direct.
///
/// # Safety
/// `deck` vient de `sr_deck_new`. Appelable depuis n'importe quel fil.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sr_deck_clear(deck: *mut SrDeck) {
    // SAFETY: garanti par l'appelant ; seul le verrou est touché.
    if let Some(deck) = unsafe { deck.as_ref() } {
        deck.request(None);
    }
}

/// # Safety
/// Appelé par un seul fil (le fil audio) ; `left` et `right` (s'il n'est pas nul) ont `frames` échantillons.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sr_deck_process(deck: *mut SrDeck, left: *mut f32, right: *mut f32, frames: u32) {
    if deck.is_null() || left.is_null() {
        return;
    }
    // SAFETY: garanti par l'appelant, voir ci-dessus.
    let deck = unsafe { &mut *deck };
    deck.adopt();
    if deck.plan.is_none() {
        return;
    }
    // SAFETY: tampons de `frames` échantillons fournis par l'appelant.
    let left = unsafe { std::slice::from_raw_parts_mut(left, frames as usize) };
    if right.is_null() {
        for sample in left.iter_mut() {
            let [l, r] = deck.frame([*sample; 2]);
            *sample = (l + r) * 0.5;
        }
        return;
    }
    // SAFETY: idem pour le canal droit.
    let right = unsafe { std::slice::from_raw_parts_mut(right, frames as usize) };
    for (l, r) in left.iter_mut().zip(right.iter_mut()) {
        [*l, *r] = deck.frame([*l, *r]);
    }
}

/// Tempo d'un extrait mono, ou 0 si la pulsation n'est pas franche.
///
/// # Safety
/// `samples` a `count` échantillons.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sr_tempo(samples: *const f32, count: u32, sample_rate: f32) -> f32 {
    if samples.is_null() || !sample_rate.is_finite() || sample_rate <= 8_000.0 {
        return 0.0;
    }
    // SAFETY: garanti par l'appelant.
    let samples = unsafe { std::slice::from_raw_parts(samples, count as usize) };
    crate::tempo::measure(samples, sample_rate).unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f32 = 48_000.0;
    const SECOND: usize = 48_000;

    fn tone(frame: usize, hertz: f32) -> [f32; 2] {
        [(TAU * hertz * frame as f32 / RATE).sin() * 0.5; 2]
    }

    fn run(deck: &mut SrDeck, frames: usize, hertz: f32) -> Vec<f32> {
        deck.adopt();
        (0..frames).map(|frame| deck.frame(tone(frame, hertz))[0]).collect()
    }

    fn rms(samples: &[f32]) -> f32 {
        (samples.iter().map(|sample| sample * sample).sum::<f32>() / samples.len() as f32).sqrt()
    }

    fn pair(kind: u32) -> (Vec<f32>, Vec<f32>) {
        let side = |leaving: bool| {
            let mut deck = SrDeck::new(RATE);
            let plan = deck.plan(leaving, kind, 4.0, 0.5);
            deck.request(Some(plan));
            run(&mut deck, SECOND * 5, 440.0)
        };
        (side(true), side(false))
    }

    #[test]
    fn an_idle_deck_leaves_the_sound_untouched() {
        let mut deck = SrDeck::new(RATE);
        for (frame, sample) in run(&mut deck, 1_000, 440.0).iter().enumerate() {
            assert_eq!(*sample, tone(frame, 440.0)[0]);
        }
    }

    #[test]
    fn every_kind_hands_over_from_one_track_to_the_other() {
        for kind in 0..=5 {
            let (leaving, entering) = pair(kind);
            let full = rms(&run(&mut SrDeck::new(RATE), SECOND, 440.0));
            for sample in leaving.iter().chain(&entering) {
                assert!(sample.is_finite() && sample.abs() <= 1.3, "kind {kind} : {sample}");
            }
            assert!(rms(&leaving[..SECOND / 10]) > full * 0.6, "kind {kind} : départ trop faible");
            assert!(rms(&leaving[SECOND * 4 + 10..]) == 0.0, "kind {kind} : le sortant s'entend encore");
            assert!((rms(&entering[SECOND * 4 + 10..]) - full).abs() < 0.01, "kind {kind} : l'entrant n'est pas au niveau");
        }
    }

    #[test]
    fn a_plain_fade_keeps_its_power() {
        let (leaving, entering) = pair(0);
        let middle = SECOND * 2 - 2_400..SECOND * 2 + 2_400;
        let power = rms(&leaving[middle.clone()]).powi(2) + rms(&entering[middle]).powi(2);
        assert!((power.sqrt() - 0.5 / 2f32.sqrt()).abs() < 0.01);
    }

    #[test]
    fn clearing_brings_the_direct_sound_back() {
        let mut deck = SrDeck::new(RATE);
        let plan = deck.plan(true, 3, 2.0, 0.5);
        deck.request(Some(plan));
        run(&mut deck, SECOND, 440.0);
        deck.request(None);
        assert_eq!(run(&mut deck, 100, 440.0)[50], tone(50, 440.0)[0]);
    }
}
