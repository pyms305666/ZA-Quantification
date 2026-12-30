"""正式规则的分档方向统计，由 tools/study_direction_upgrade.py --publish 生成。"""

HISTORY = {
    "ultra": {
        "start": "2025-10-09",
        "end": "2026-09-24",
        "overall": {
            "n": 23221,
            "signals": 6971,
            "hits": 3236,
            "long": 3923,
            "long_hits": 1866,
            "short": 3048,
            "short_hits": 1370
        },
        "by_product": {
            "CZCE.AP": {
                "n": 2022,
                "signals": 632,
                "hits": 299,
                "long": 360,
                "long_hits": 172,
                "short": 272,
                "short_hits": 127
            },
            "CZCE.OI": {
                "n": 3357,
                "signals": 1007,
                "hits": 483,
                "long": 519,
                "long_hits": 258,
                "short": 488,
                "short_hits": 225
            },
            "CZCE.SF": {
                "n": 1906,
                "signals": 593,
                "hits": 249,
                "long": 367,
                "long_hits": 157,
                "short": 226,
                "short_hits": 92
            },
            "DCE.eb": {
                "n": 2992,
                "signals": 948,
                "hits": 458,
                "long": 528,
                "long_hits": 258,
                "short": 420,
                "short_hits": 200
            },
            "DCE.p": {
                "n": 3401,
                "signals": 1028,
                "hits": 470,
                "long": 491,
                "long_hits": 229,
                "short": 537,
                "short_hits": 241
            },
            "DCE.pg": {
                "n": 3081,
                "signals": 921,
                "hits": 425,
                "long": 583,
                "long_hits": 289,
                "short": 338,
                "short_hits": 136
            },
            "DCE.y": {
                "n": 3403,
                "signals": 940,
                "hits": 420,
                "long": 532,
                "long_hits": 237,
                "short": 408,
                "short_hits": 183
            },
            "INE.lu": {
                "n": 3059,
                "signals": 902,
                "hits": 432,
                "long": 543,
                "long_hits": 266,
                "short": 359,
                "short_hits": 166
            }
        }
    },
    "short": {
        "start": "2025-10-09",
        "end": "2026-09-22",
        "overall": {
            "n": 3047,
            "signals": 937,
            "hits": 416,
            "long": 488,
            "long_hits": 229,
            "short": 449,
            "short_hits": 187
        },
        "by_product": {
            "CZCE.MA": {
                "n": 380,
                "signals": 121,
                "hits": 62,
                "long": 62,
                "long_hits": 35,
                "short": 59,
                "short_hits": 27
            },
            "CZCE.SR": {
                "n": 384,
                "signals": 119,
                "hits": 56,
                "long": 37,
                "long_hits": 13,
                "short": 82,
                "short_hits": 43
            },
            "DCE.i": {
                "n": 381,
                "signals": 150,
                "hits": 68,
                "long": 102,
                "long_hits": 50,
                "short": 48,
                "short_hits": 18
            },
            "DCE.m": {
                "n": 384,
                "signals": 110,
                "hits": 54,
                "long": 72,
                "long_hits": 36,
                "short": 38,
                "short_hits": 18
            },
            "DCE.p": {
                "n": 383,
                "signals": 110,
                "hits": 50,
                "long": 62,
                "long_hits": 29,
                "short": 48,
                "short_hits": 21
            },
            "DCE.y": {
                "n": 378,
                "signals": 99,
                "hits": 39,
                "long": 76,
                "long_hits": 36,
                "short": 23,
                "short_hits": 3
            },
            "SHFE.hc": {
                "n": 380,
                "signals": 121,
                "hits": 46,
                "long": 51,
                "long_hits": 21,
                "short": 70,
                "short_hits": 25
            },
            "SHFE.rb": {
                "n": 377,
                "signals": 107,
                "hits": 41,
                "long": 26,
                "long_hits": 9,
                "short": 81,
                "short_hits": 32
            }
        }
    },
    "medium": {
        "start": "2025-10-09",
        "end": "2026-09-03",
        "overall": {
            "n": 1358,
            "signals": 466,
            "hits": 194,
            "long": 185,
            "long_hits": 85,
            "short": 281,
            "short_hits": 109
        },
        "by_product": {
            "CZCE.MA": {
                "n": 172,
                "signals": 73,
                "hits": 28,
                "long": 29,
                "long_hits": 10,
                "short": 44,
                "short_hits": 18
            },
            "CZCE.SR": {
                "n": 172,
                "signals": 76,
                "hits": 43,
                "long": 6,
                "long_hits": 3,
                "short": 70,
                "short_hits": 40
            },
            "DCE.i": {
                "n": 172,
                "signals": 45,
                "hits": 20,
                "long": 24,
                "long_hits": 13,
                "short": 21,
                "short_hits": 7
            },
            "DCE.m": {
                "n": 172,
                "signals": 75,
                "hits": 35,
                "long": 52,
                "long_hits": 32,
                "short": 23,
                "short_hits": 3
            },
            "DCE.p": {
                "n": 172,
                "signals": 52,
                "hits": 21,
                "long": 29,
                "long_hits": 10,
                "short": 23,
                "short_hits": 11
            },
            "DCE.y": {
                "n": 172,
                "signals": 42,
                "hits": 16,
                "long": 42,
                "long_hits": 16,
                "short": 0,
                "short_hits": 0
            },
            "SHFE.hc": {
                "n": 163,
                "signals": 44,
                "hits": 10,
                "long": 2,
                "long_hits": 1,
                "short": 42,
                "short_hits": 9
            },
            "SHFE.rb": {
                "n": 163,
                "signals": 59,
                "hits": 21,
                "long": 1,
                "long_hits": 0,
                "short": 58,
                "short_hits": 21
            }
        }
    },
    "long": {
        "start": "2025-10-09",
        "end": "2026-07-30",
        "overall": {
            "n": 758,
            "signals": 196,
            "hits": 85,
            "long": 66,
            "long_hits": 27,
            "short": 130,
            "short_hits": 58
        },
        "by_product": {
            "CZCE.MA": {
                "n": 97,
                "signals": 38,
                "hits": 21,
                "long": 13,
                "long_hits": 7,
                "short": 25,
                "short_hits": 14
            },
            "CZCE.SR": {
                "n": 97,
                "signals": 41,
                "hits": 31,
                "long": 4,
                "long_hits": 0,
                "short": 37,
                "short_hits": 31
            },
            "DCE.i": {
                "n": 97,
                "signals": 10,
                "hits": 4,
                "long": 6,
                "long_hits": 2,
                "short": 4,
                "short_hits": 2
            },
            "DCE.m": {
                "n": 97,
                "signals": 28,
                "hits": 7,
                "long": 14,
                "long_hits": 7,
                "short": 14,
                "short_hits": 0
            },
            "DCE.p": {
                "n": 97,
                "signals": 12,
                "hits": 0,
                "long": 12,
                "long_hits": 0,
                "short": 0,
                "short_hits": 0
            },
            "DCE.y": {
                "n": 97,
                "signals": 15,
                "hits": 10,
                "long": 15,
                "long_hits": 10,
                "short": 0,
                "short_hits": 0
            },
            "SHFE.hc": {
                "n": 88,
                "signals": 24,
                "hits": 1,
                "long": 2,
                "long_hits": 1,
                "short": 22,
                "short_hits": 0
            },
            "SHFE.rb": {
                "n": 88,
                "signals": 28,
                "hits": 11,
                "long": 0,
                "long_hits": 0,
                "short": 28,
                "short_hits": 11
            }
        }
    }
}
