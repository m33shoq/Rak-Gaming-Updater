import nymrissaWavecallerArt from '@/assets/review-encounters/3379.webp';
import sszorakArt from '@/assets/review-encounters/3420.webp';
import twinFangsArt from '@/assets/review-encounters/3421.webp';
import coiledAltarArt from '@/assets/review-encounters/3429.webp';
import entombedSentinelsArt from '@/assets/review-encounters/3445.webp';
import vashnikArt from '@/assets/review-encounters/3455.webp';
import nekzaliArt from '@/assets/review-encounters/3470.webp';
import ulatekArt from '@/assets/review-encounters/3492.webp';
import lostExplorersArt from '@/assets/review-encounters/3497.webp';
import kithixArt from '@/assets/review-encounters/3513.webp';
import azhemothArt from '@/assets/review-encounters/3540.webp';
import kethrezarArt from '@/assets/review-encounters/3541.webp';
import eccutusArt from '@/assets/review-encounters/3542.webp';
import vixilathArt from '@/assets/review-encounters/3543.webp';
import oracleArt from '@/assets/review-encounters/3544.webp';
import gemellusPrimeArt from '@/assets/review-encounters/3545.webp';
import archaedasArt from '@/assets/review-encounters/3546.webp';
import xalatathArt from '@/assets/review-encounters/3547.webp';
import noctinaxxArt from '@/assets/review-encounters/3549.webp';

// Maintenance workflow and source provenance: docs/reviews-maintenance.md
const REVIEW_ENCOUNTER_ART: Readonly<Record<number, string>> = {
	3379: nymrissaWavecallerArt,
	3420: sszorakArt,
	3421: twinFangsArt,
	3429: coiledAltarArt,
	3445: entombedSentinelsArt,
	3455: vashnikArt,
	3470: nekzaliArt,
	3492: ulatekArt,
	3497: lostExplorersArt,
	3513: kithixArt,
	3540: azhemothArt,
	3541: kethrezarArt,
	3542: eccutusArt,
	3543: vixilathArt,
	3544: oracleArt,
	3545: gemellusPrimeArt,
	3546: archaedasArt,
	3547: xalatathArt,
	3549: noctinaxxArt,
	// Warcraft Logs has separate encounter IDs for Eclipse PTR reports.
	53540: azhemothArt,
	53541: kethrezarArt,
	53542: eccutusArt,
	53543: vixilathArt,
	53544: oracleArt,
	53545: gemellusPrimeArt,
	53546: archaedasArt,
	53547: xalatathArt,
	53549: noctinaxxArt,
};

export function getReviewEncounterArt(encounterID: number | null | undefined): string | undefined {
	if (typeof encounterID !== 'number' || !Number.isFinite(encounterID)) return undefined;
	return REVIEW_ENCOUNTER_ART[encounterID];
}
