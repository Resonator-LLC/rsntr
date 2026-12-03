//! Wall-clock dates and time zones, as the planner keeps them: a string in
//! the item's own zone, `YYYY-MM-DD` for a whole day or `YYYY-MM-DDTHH:mm`
//! for a time. Mirrors `client/src/planner/model/dates.ts`; only what
//! reminders and the calendar file need.
//!
//! The time-zone database is the one bundled with `jiff`. It is used for
//! one thing: the offset of a zone at a moment.

use jiff::Timestamp;
use jiff::tz::TimeZone;

/// The parts of a wall-clock string: year, month, day, hour, minute.
pub type Parts = (i64, u32, u32, u32, u32);

pub fn is_all_day(start: &str) -> bool {
    !start.contains('T')
}

/// The day of a start, `YYYY-MM-DD`.
pub fn day_of(start: &str) -> &str {
    start.get(..10).unwrap_or(start)
}

/// The time of a start, `HH:mm`; empty for a whole day.
pub fn time_of(start: &str) -> &str {
    if is_all_day(start) {
        ""
    } else {
        start.get(11..16).unwrap_or("")
    }
}

fn digits(text: &str) -> Option<u32> {
    (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()))
        .then(|| text.parse().ok())
        .flatten()
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 => 29,
        _ => 28,
    }
}

/// The parts of a wall-clock string, if it is one (`validWall`): the
/// exact form, a day that exists, an hour below 24 and a minute below 60.
/// Years before 100 are refused: the client reads them as 19xx.
pub fn parse_wall(wall: &str) -> Option<Parts> {
    let bytes = wall.as_bytes();
    if !(bytes.len() == 10 || bytes.len() == 16) || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year = i64::from(digits(wall.get(0..4)?)?);
    let month = digits(wall.get(5..7)?)?;
    let day = digits(wall.get(8..10)?)?;
    let (hour, minute) = if bytes.len() == 16 {
        if bytes[10] != b'T' || bytes[13] != b':' {
            return None;
        }
        (digits(wall.get(11..13)?)?, digits(wall.get(14..16)?)?)
    } else {
        (0, 0)
    };
    let valid = year >= 100
        && (1..=12).contains(&month)
        && day >= 1
        && day <= days_in_month(year, month)
        && hour < 24
        && minute < 60;
    valid.then_some((year, month, day, hour, minute))
}

pub fn valid_wall(wall: &str) -> bool {
    parse_wall(wall).is_some()
}

/// Days since 1970-01-01 of a day of the Gregorian calendar.
pub fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let month = i64::from(month);
    let day_of_year =
        (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + i64::from(day) - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// The day of the Gregorian calendar a number of days after 1970-01-01.
pub fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let days = days + 719_468;
    let era = days.div_euclid(146_097);
    let day_of_era = days.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * shifted_month + 2) / 5 + 1) as u32;
    let month = if shifted_month < 10 {
        shifted_month + 3
    } else {
        shifted_month - 9
    } as u32;
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// A wall-clock time read as UTC, in ms.
fn utc_millis((year, month, day, hour, minute): Parts) -> i64 {
    (days_from_civil(year, month, day) * 1440 + i64::from(hour) * 60 + i64::from(minute)) * 60_000
}

/// The zone of a name of the time-zone database; `None` if there is no
/// such zone. Names are matched without regard to case.
pub fn zone(name: &str) -> Option<TimeZone> {
    jiff::tz::db().get(name).ok()
}

/// Minutes the zone is ahead of UTC at that moment (`offsetAt`). Seconds
/// of an offset are dropped the way the client drops them: the wall
/// clock is cut to the minute.
fn offset_at(ms: i64, zone: &TimeZone) -> Option<i64> {
    let timestamp = Timestamp::from_millisecond(ms).ok()?;
    let offset = i64::from(zone.to_offset(timestamp).seconds());
    let wall_minute = (ms.div_euclid(1000) + offset).div_euclid(60);
    Some(wall_minute - ms.div_euclid(60_000))
}

/// The moment a wall-clock time happens in a zone, in ms (`instant`).
/// `None` if the string is not a wall-clock time. An unknown zone counts
/// as UTC.
///
/// At a clock change this gives what the client gives, by the same two
/// steps. Which reading that is depends on the zone. East of UTC a time
/// that is skipped is taken an hour later and of a time that comes twice
/// the second one counts; west of UTC it is an hour earlier and the first
/// one. The tests and the shared test file pin this down.
pub fn instant(wall: &str, zone_name: &str) -> Option<i64> {
    let guess = utc_millis(parse_wall(wall)?);
    let Some(zone) = zone(zone_name) else {
        return Some(guess);
    };
    let at = || {
        let first = guess - offset_at(guess, &zone)? * 60_000;
        // Near a clock change the offset at the guess is not the one at
        // the answer.
        Some(guess - offset_at(first, &zone)? * 60_000)
    };
    Some(at().unwrap_or(guess))
}

/// The day a number of days after a day, `YYYY-MM-DD` (`addDays`).
pub fn add_days(day: &str, n: i64) -> Option<String> {
    let (year, month, day, _, _) = parse_wall(day_of(day))?;
    let (year, month, day) = civil_from_days(days_from_civil(year, month, day) + n);
    Some(format!("{year:04}-{month:02}-{day:02}"))
}

const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// `Fri 2026-11-27` (`formatDay`).
pub fn format_day(day: &str) -> Option<String> {
    let (year, month, date, _, _) = parse_wall(day_of(day))?;
    // 1970-01-01 was a Thursday.
    let weekday = (days_from_civil(year, month, date) + 4).rem_euclid(7) as usize;
    Some(format!("{} {}", DAYS[weekday], day_of(day)))
}

/// A number the way JavaScript prints it, for the numbers that occur
/// here: whole numbers without a fraction.
pub fn number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e15 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

/// `1 d 2 h 30 min` (`formatDuration`).
pub fn format_duration(minutes: f64) -> String {
    let days = (minutes / 1440.0).floor();
    let hours = ((minutes % 1440.0) / 60.0).floor();
    let rest = minutes % 60.0;
    let mut parts = Vec::new();
    if days != 0.0 {
        parts.push(format!("{} d", number(days)));
    }
    if hours != 0.0 {
        parts.push(format!("{} h", number(hours)));
    }
    if rest != 0.0 {
        parts.push(format!("{} min", number(rest)));
    }
    if parts.is_empty() {
        "0 min".to_owned()
    } else {
        parts.join(" ")
    }
}

/// `Fri 2026-11-27 18:00, 1 h` (`formatWhen`). `None` if the start is not
/// a wall-clock time.
pub fn format_when(start: &str, duration: Option<f64>) -> Option<String> {
    let mut out = format_day(start)?;
    let time = time_of(start);
    if !time.is_empty() {
        out.push(' ');
        out.push_str(time);
    }
    if let Some(duration) = duration.filter(|d| *d != 0.0) {
        out.push_str(", ");
        out.push_str(&format_duration(duration));
    }
    Some(out)
}

/// A moment as `YYYYMMDDTHHMMSSZ`, the form of the calendar file.
pub fn utc_stamp(ms: i64) -> String {
    let seconds = ms.div_euclid(1000);
    let (year, month, day) = civil_from_days(seconds.div_euclid(86_400));
    let of_day = seconds.rem_euclid(86_400);
    format!(
        "{year:04}{month:02}{day:02}T{:02}{:02}{:02}Z",
        of_day / 3600,
        of_day % 3600 / 60,
        of_day % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utc(year: i64, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
        utc_millis((year, month, day, hour, minute))
    }

    #[test]
    fn wall_clock_strings_are_checked() {
        for good in [
            "2026-11-27",
            "2026-11-27T18:00",
            "2024-02-29",
            "2026-01-01T23:59",
        ] {
            assert!(valid_wall(good), "{good}");
        }
        for bad in [
            "",
            "2026-11-27T",
            "2026-11-27 18:00",
            "2026-11-27T18:00:00",
            "2026-02-29",
            "2026-13-01",
            "2026-00-10",
            "2026-11-31",
            "2026-11-27T24:00",
            "2026-11-27T18:60",
            "26-11-27",
            "2026-1-27",
            "+026-11-27",
            "0099-01-01",
            "2026-11-27T1\u{0661}:00",
        ] {
            assert!(!valid_wall(bad), "{bad}");
        }
    }

    #[test]
    fn days_and_dates_agree() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(days_from_civil(2000, 3, 1), 11_017);
        for days in [-800_000, -1, 0, 59, 60, 11_016, 11_017, 20_000, 2_932_896] {
            let (year, month, day) = civil_from_days(days);
            assert_eq!(days_from_civil(year, month, day), days);
        }
        assert_eq!(add_days("2026-12-31", 1).unwrap(), "2027-01-01");
        assert_eq!(add_days("2024-03-01", -1).unwrap(), "2024-02-29");
        assert_eq!(add_days("2026-11-27T18:00", 7).unwrap(), "2026-12-04");
        assert_eq!(add_days("nope", 1), None);
    }

    #[test]
    fn a_time_is_a_moment_in_its_zone() {
        // Yerevan is four hours ahead, all year.
        assert_eq!(
            instant("2026-11-27T18:00", "Asia/Yerevan"),
            Some(utc(2026, 11, 27, 14, 0))
        );
        // A whole day starts at midnight there.
        assert_eq!(
            instant("2026-11-27", "Asia/Yerevan"),
            Some(utc(2026, 11, 26, 20, 0))
        );
        // Summer and winter time.
        assert_eq!(
            instant("2026-07-01T12:00", "Europe/Berlin"),
            Some(utc(2026, 7, 1, 10, 0))
        );
        assert_eq!(
            instant("2026-12-01T12:00", "Europe/Berlin"),
            Some(utc(2026, 12, 1, 11, 0))
        );
        // Zones west of UTC, with half hours, and names in any case.
        assert_eq!(
            instant("2026-01-15T09:00", "America/New_York"),
            Some(utc(2026, 1, 15, 14, 0))
        );
        assert_eq!(
            instant("2026-01-15T09:00", "Asia/Kolkata"),
            Some(utc(2026, 1, 15, 3, 30))
        );
        assert_eq!(
            instant("2026-01-15T09:00", "asia/kolkata"),
            Some(utc(2026, 1, 15, 3, 30))
        );
    }

    #[test]
    fn an_unknown_zone_counts_as_utc_and_a_bad_string_as_nothing() {
        assert_eq!(
            instant("2026-11-27T18:00", "Mars/Phobos"),
            Some(utc(2026, 11, 27, 18, 0))
        );
        assert_eq!(
            instant("2026-11-27T18:00", ""),
            Some(utc(2026, 11, 27, 18, 0))
        );
        assert_eq!(instant("tomorrow", "UTC"), None);
        assert_eq!(instant("2026-02-30", "UTC"), None);
    }

    #[test]
    fn clock_changes_are_read_as_the_client_reads_them() {
        // Berlin, 2026-03-29: 02:00 becomes 03:00. 02:30 does not exist
        // and is taken as half an hour after the change.
        assert_eq!(
            instant("2026-03-29T02:30", "Europe/Berlin"),
            Some(utc(2026, 3, 29, 1, 30))
        );
        assert_eq!(
            instant("2026-03-29T01:59", "Europe/Berlin"),
            Some(utc(2026, 3, 29, 0, 59))
        );
        assert_eq!(
            instant("2026-03-29T03:00", "Europe/Berlin"),
            Some(utc(2026, 3, 29, 1, 0))
        );
        // Berlin, 2026-10-25: 03:00 becomes 02:00. 02:30 comes twice; the
        // second one counts.
        assert_eq!(
            instant("2026-10-25T02:30", "Europe/Berlin"),
            Some(utc(2026, 10, 25, 1, 30))
        );
        assert_eq!(
            instant("2026-10-25T01:59", "Europe/Berlin"),
            Some(utc(2026, 10, 24, 23, 59))
        );
        assert_eq!(
            instant("2026-10-25T03:00", "Europe/Berlin"),
            Some(utc(2026, 10, 25, 2, 0))
        );
        // New York, 2026-03-08 and 2026-11-01: west of UTC the skipped
        // 02:30 is taken as 01:30, and of the two 01:30 the first counts.
        assert_eq!(
            instant("2026-03-08T02:30", "America/New_York"),
            Some(utc(2026, 3, 8, 6, 30))
        );
        assert_eq!(
            instant("2026-11-01T01:30", "America/New_York"),
            Some(utc(2026, 11, 1, 5, 30))
        );
        // A whole day on a day of 23 hours still starts at its midnight.
        assert_eq!(
            instant("2026-03-29", "Europe/Berlin"),
            Some(utc(2026, 3, 28, 23, 0))
        );
        // Lord Howe Island moves by half an hour.
        assert_eq!(
            instant("2026-10-04T02:15", "Australia/Lord_Howe"),
            Some(utc(2026, 10, 3, 15, 45))
        );
    }

    #[test]
    fn days_and_lengths_are_written_as_the_client_writes_them() {
        assert_eq!(format_day("2026-11-27").unwrap(), "Fri 2026-11-27");
        assert_eq!(format_day("1969-12-31").unwrap(), "Wed 1969-12-31");
        assert_eq!(format_duration(0.0), "0 min");
        assert_eq!(format_duration(45.0), "45 min");
        assert_eq!(format_duration(60.0), "1 h");
        assert_eq!(format_duration(1530.0), "1 d 1 h 30 min");
        assert_eq!(format_duration(30.5), "30.5 min");
        assert_eq!(
            format_when("2026-11-27T18:00", Some(60.0)).unwrap(),
            "Fri 2026-11-27 18:00, 1 h"
        );
        assert_eq!(format_when("2026-11-27", None).unwrap(), "Fri 2026-11-27");
        assert_eq!(
            format_when("2026-11-27", Some(0.0)).unwrap(),
            "Fri 2026-11-27"
        );
        assert_eq!(format_when("soon", None), None);
    }

    #[test]
    fn moments_are_stamped_in_utc() {
        assert_eq!(utc_stamp(utc(2026, 11, 27, 10, 0)), "20261127T100000Z");
        assert_eq!(utc_stamp(0), "19700101T000000Z");
        assert_eq!(utc_stamp(-1), "19691231T235959Z");
        assert_eq!(utc_stamp(1_795_702_683_999), "20261126T141803Z");
    }
}
