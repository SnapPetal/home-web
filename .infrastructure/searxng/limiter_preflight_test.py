import copy
import unittest
from limiter_preflight import validate

class CapacityTests(unittest.TestCase):
    def setUp(self):
        self.service = {'power':'nano','scale':1,'currentDeployment':{'state':'ACTIVE','containers':{'searxng':'s','cloudflared':'c'}}}
        self.metrics = {'metricData':[{'maximum':50.0} for _ in range(12)]}

    def test_headroom(self):
        self.assertEqual(validate(self.service,self.metrics)['memory_peak_percent'],50)

    def test_capacity_guard(self):
        for value in [70,90]:
            self.metrics['metricData'][0]['maximum']=value
            with self.assertRaises(ValueError):validate(self.service,self.metrics)

    def test_missing_metrics(self):
        with self.assertRaises(ValueError):validate(self.service, {})

    def test_refuses_public_origin(self):
        self.service['currentDeployment']['publicEndpoint']={'containerName':'searxng'}
        with self.assertRaises(ValueError):validate(self.service,self.metrics)

    def test_no_resize_or_scaling(self):
        for field,value in [('scale',2),('power','micro')]:
            s=copy.deepcopy(self.service);s[field]=value
            with self.assertRaises(ValueError):validate(s,self.metrics)

    def test_missing_connector(self):
        self.service['currentDeployment']['containers']['cloudflared']=None
        with self.assertRaises(ValueError):validate(self.service,self.metrics)

if __name__=='__main__':unittest.main()

