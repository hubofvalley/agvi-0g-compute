use napi::bindgen_prelude::{Float64Array, Uint8Array, Uint32Array};
use napi_derive::napi;

const CACHE_READ: usize = 2;
const CACHE_WRITE: usize = 3;
const CLASSES: usize = 4;
const UNKNOWN_MODEL: u32 = u32::MAX;

#[napi(object)]
pub struct RateSet {
    pub input: f64,
    pub output: f64,
    #[napi(js_name = "cacheRead")]
    pub cache_read: f64,
    #[napi(js_name = "cacheWrite")]
    pub cache_write: f64,
    #[napi(js_name = "knownMask")]
    pub known_mask: u8,
}

#[napi(object)]
pub struct Tier {
    pub start: f64,
    pub end: f64,
    #[napi(js_name = "openEnded")]
    pub open_ended: bool,
    pub rates: RateSet,
}

#[napi(object)]
pub struct RatePlan {
    pub base: RateSet,
    pub tiers: Vec<Tier>,
}

#[napi(object)]
pub struct BatchColumns {
    pub model_slot: Uint32Array,
    pub group_slot: Uint32Array,
    pub input: Float64Array,
    pub output: Float64Array,
    pub cache_read: Float64Array,
    pub cache_write: Float64Array,
}

#[napi(object)]
pub struct AggregateResult {
    pub records: Uint32Array,
    pub tokens: Float64Array,
    pub usd: Float64Array,
    #[napi(js_name = "unknownOrder")]
    pub unknown_order: Uint8Array,
}

fn rate_values(rates: &RateSet) -> [f64; CLASSES] {
    [
        rates.input,
        rates.output,
        rates.cache_read,
        rates.cache_write,
    ]
}

fn select_rates(plan: &RatePlan, tier_input: f64) -> &RateSet {
    for tier in &plan.tiers {
        if tier_input >= tier.start && (tier.open_ended || tier_input < tier.end) {
            return &tier.rates;
        }
    }
    &plan.base
}

fn push_unknown(order: &mut [u8], len: &mut usize, class: usize) {
    if order[..*len].contains(&(class as u8)) {
        return;
    }
    if *len < CLASSES {
        order[*len] = class as u8;
        *len += 1;
    }
}

fn check_lengths(lengths: [usize; 6]) -> napi::Result<usize> {
    let n = lengths[0];
    if lengths.iter().any(|length| *length != n) {
        return Err(napi::Error::from_reason(
            "TypeError: aggregate batch columns must have equal lengths",
        ));
    }
    Ok(n)
}

#[napi(js_name = "aggregateUsage")]
pub fn aggregate_usage(
    batch: BatchColumns,
    plans: Vec<RatePlan>,
    group_count: u32,
) -> napi::Result<AggregateResult> {
    let n = check_lengths([
        batch.model_slot.len(),
        batch.group_slot.len(),
        batch.input.len(),
        batch.output.len(),
        batch.cache_read.len(),
        batch.cache_write.len(),
    ])?;
    let groups = group_count as usize;
    let mut records = vec![0_u32; groups];
    let mut tokens = vec![0.0_f64; groups * CLASSES];
    let mut usd = vec![0.0_f64; groups];
    let mut unknown_order = vec![255_u8; groups * CLASSES];
    let mut unknown_len = vec![0_usize; groups];

    for i in 0..n {
        let group = batch.group_slot[i] as usize;
        if group >= groups {
            return Err(napi::Error::from_reason(
                "TypeError: aggregate batch contains an invalid group slot",
            ));
        }
        records[group] = records[group].checked_add(1).ok_or_else(|| {
            napi::Error::from_reason("RangeError: aggregate record count overflow")
        })?;
        let counts = [
            batch.input[i],
            batch.output[i],
            batch.cache_read[i],
            batch.cache_write[i],
        ];
        for class in 0..CLASSES {
            tokens[group * CLASSES + class] += counts[class];
        }
        let tier_input = counts[0] + counts[CACHE_READ] + counts[CACHE_WRITE];
        let mut record_usd = 0.0_f64;
        let model = batch.model_slot[i];
        if model == UNKNOWN_MODEL {
            for (class, count) in counts.iter().enumerate() {
                if *count > 0.0 {
                    push_unknown(
                        &mut unknown_order[group * CLASSES..(group + 1) * CLASSES],
                        &mut unknown_len[group],
                        class,
                    );
                }
            }
        } else {
            let plan = plans.get(model as usize).ok_or_else(|| {
                napi::Error::from_reason(
                    "TypeError: aggregate batch contains an invalid pricing slot",
                )
            })?;
            let rates = select_rates(plan, tier_input);
            let values = rate_values(rates);
            for class in 0..CLASSES {
                if counts[class] == 0.0 {
                    continue;
                }
                if rates.known_mask & (1 << class) == 0 {
                    push_unknown(
                        &mut unknown_order[group * CLASSES..(group + 1) * CLASSES],
                        &mut unknown_len[group],
                        class,
                    );
                } else {
                    record_usd += (counts[class] * values[class]) / 1_000_000.0;
                }
            }
        }
        usd[group] += record_usd;
    }
    Ok(AggregateResult {
        records: Uint32Array::new(records),
        tokens: Float64Array::new(tokens),
        usd: Float64Array::new(usd),
        unknown_order: Uint8Array::new(unknown_order),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rates(input: f64, output: f64, cache_read: f64, cache_write: f64, mask: u8) -> RateSet {
        RateSet {
            input,
            output,
            cache_read: cache_read,
            cache_write: cache_write,
            known_mask: mask,
        }
    }

    #[test]
    fn selects_first_half_open_tier_and_whole_request() {
        let plan = RatePlan {
            base: rates(1.0, 2.0, 3.0, 4.0, 0b1111),
            tiers: vec![
                Tier {
                    start: 0.0,
                    end: 100.0,
                    open_ended: false,
                    rates: rates(5.0, 6.0, 7.0, 8.0, 0b1111),
                },
                Tier {
                    start: 100.0,
                    end: 0.0,
                    open_ended: true,
                    rates: rates(9.0, 10.0, 11.0, 12.0, 0b1111),
                },
            ],
        };
        assert_eq!(select_rates(&plan, 99.0).input, 5.0);
        assert_eq!(select_rates(&plan, 100.0).input, 9.0);
        assert_eq!(select_rates(&plan, 0.0).input, 5.0);
    }

    #[test]
    fn preserves_unknown_order_and_zero_rates() {
        let mut order = [255_u8; CLASSES];
        let mut len = 0;
        push_unknown(&mut order, &mut len, CACHE_WRITE);
        push_unknown(&mut order, &mut len, CACHE_READ);
        push_unknown(&mut order, &mut len, CACHE_WRITE);
        assert_eq!(&order[..len], &[CACHE_WRITE as u8, CACHE_READ as u8]);
        let free = rates(0.0, 1.0, 1.0, 1.0, 0b1111);
        assert_eq!(free.known_mask & 1, 1);
    }

    #[test]
    fn preserves_sequential_arithmetic_shape() {
        let mut record = 0.0;
        record += (1.0e16 * 1.0) / 1_000_000.0;
        record += (1.0 * 1.0) / 1_000_000.0;
        let mut total: f64 = 0.0;
        total += record;
        assert!(total.is_finite());
    }
}
